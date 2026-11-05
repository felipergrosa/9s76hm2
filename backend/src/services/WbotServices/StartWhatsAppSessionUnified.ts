import { initWASocket, getWbotIsReconnecting, getWbotSessionExists } from "../../libs/wbot";
import { acquireWbotLock, renewWbotLock, releaseWbotLock } from "../../libs/wbotMutex";
import { WhatsAppFactory } from "../../libs/whatsapp";
import Whatsapp from "../../models/Whatsapp";
import wbotMessageListener from "./wbotMessageListener";
import { getIO } from "../../libs/socket";
import wbotMonitor from "./wbotMonitor";
import logger from "../../utils/logger";
import * as Sentry from "@sentry/node";
import sanitizeWhatsapp from "../../helpers/sanitizeWhatsapp";

// Retry quando o lock é negado. Caso típico: redeploy do Swarm — o container
// antigo deixa o lock no Redis (TTL 180s) e o novo container sobe antes dele
// expirar. Sem retry a sessão nunca era iniciada e campanhas ficavam presas.
const LOCK_DENIED_RETRY_MS = 190_000; // > LOCK_TTL_SECONDS (180s) do wbotMutex
const LOCK_DENIED_MAX_RETRIES = 5;
const lockDeniedRetries = new Map<number, number>();

const scheduleLockDeniedRetry = (whatsappId: number, companyId: number): void => {
  const attempt = (lockDeniedRetries.get(whatsappId) || 0) + 1;
  if (attempt > LOCK_DENIED_MAX_RETRIES) {
    logger.error(`[StartSession] Lock para whatsappId=${whatsappId} negado ${LOCK_DENIED_MAX_RETRIES}x; desistindo do retry automático.`);
    lockDeniedRetries.delete(whatsappId);
    return;
  }
  lockDeniedRetries.set(whatsappId, attempt);
  logger.info(`[StartSession] Retry ${attempt}/${LOCK_DENIED_MAX_RETRIES} para whatsappId=${whatsappId} em ${LOCK_DENIED_RETRY_MS / 1000}s (aguardando lock expirar).`);

  setTimeout(async () => {
    try {
      if (getWbotSessionExists(whatsappId)) {
        lockDeniedRetries.delete(whatsappId);
        return;
      }
      const fresh = await Whatsapp.findByPk(whatsappId);
      if (!fresh || fresh.status === "DISCONNECTED" || fresh.status === "PENDING") {
        lockDeniedRetries.delete(whatsappId);
        return;
      }
      await StartWhatsAppSessionUnified(fresh, companyId);
    } catch (err: any) {
      logger.error(`[StartSession] Erro no retry de lock para whatsappId=${whatsappId}: ${err?.message}`);
    }
  }, LOCK_DENIED_RETRY_MS);
};

/**
 * Inicia sessão WhatsApp usando adapters (Baileys ou Official API)
 * Versão unificada que detecta automaticamente o tipo de canal
 */
export const StartWhatsAppSessionUnified = async (
  whatsapp: Whatsapp,
  companyId: number
): Promise<void> => {
  const channelType = whatsapp.channelType || "baileys";

  // PROTEÇÃO: Evitar inicialização duplicada
  if (getWbotIsReconnecting(whatsapp.id)) {
    logger.warn(`[StartSession] whatsappId=${whatsapp.id} já está sendo iniciado/reconectado. Ignorando chamada duplicada.`);
    return;
  }

  // PROTEÇÃO: Verificar se sessão já está ativa
  if (getWbotSessionExists(whatsapp.id)) {
    logger.warn(`[StartSession] whatsappId=${whatsapp.id} já está conectado. Ignorando chamada duplicada.`);
    return;
  }

  logger.info(`[StartSession] Iniciando ${channelType} para whatsappId=${whatsapp.id}`);

  // Canais inbound-only via HTTP/webhook (webchat, telegram): não há sessão
  // Baileys/Official para iniciar. Early return evita o throw "não suportado"
  // e a consequente marcação DISCONNECTED de conexões sadias.
  if (channelType === "webchat" || channelType === "telegram") {
    logger.info(`[StartSession] Canal ${channelType} não usa sessão — nada a iniciar para whatsappId=${whatsapp.id}`);
    return;
  }

  const io = getIO();
  io.of(`/workspace-${companyId}`)
    .emit(`company-${companyId}-whatsappSession`, {
      action: "update",
      session: sanitizeWhatsapp(whatsapp)
    });

  try {
    if (channelType === "baileys") {
      // ===== BAILEYS (não oficial) =====
      logger.info(`[StartSession] Usando Baileys para whatsappId=${whatsapp.id}`);

      const hasLock = await acquireWbotLock(whatsapp.id, "StartWhatsAppSessionUnified-Baileys");
      if (!hasLock) {
        logger.warn(`[StartSession] Lock negado para whatsappId=${whatsapp.id}; outra instância controla a sessão.`);
        scheduleLockDeniedRetry(whatsapp.id, companyId);
        return;
      }
      lockDeniedRetries.delete(whatsapp.id);

      await whatsapp.update({ status: "OPENING" });

      const wbot = await initWASocket(whatsapp);

      // se retornou null, é pq houve algum erro na inicialização
      if (!wbot) {
        logger.error(`[StartSession] initWASocket retornou null para whatsappId=${whatsapp.id}, limpando flag de reconexão`);
        // LIMPAR FLAG de reconexão para permitir novas tentativas
        const { clearReconnectingFlag } = await import("../../libs/wbot");
        clearReconnectingFlag(whatsapp.id);
        return;
      }

      if (wbot.id) {
        // Configurar listeners Baileys (código existente)
        wbotMessageListener(wbot, companyId);
        wbotMonitor(wbot, whatsapp, companyId);

        // NOTA: lid-mapping.update é tratado pelo wbotMonitor.ts (handler unificado)
        // O handler do wbotMonitor faz persistência + merge de contatos duplicados + promoção de PENDING_

        // NOTA: Lock simplificado para single-instance - não precisa de heartbeat
        // A flag reconnectingWhatsapps em wbot.ts previne reconexões duplicadas

        logger.info(`[StartSession] Baileys iniciado com sucesso: ${wbot.user?.id}`);
      }
      // Casos raros onde wbot é criado mas sem ID (falha parcial) - não precisa de ação especial

    } else if (channelType === "official") {
      // ===== WHATSAPP BUSINESS API OFICIAL =====
      logger.info(`[StartSession] Usando Official API para whatsappId=${whatsapp.id}`);

      const hasLock = await acquireWbotLock(whatsapp.id, "StartWhatsAppSessionUnified-Official");
      if (!hasLock) {
        logger.warn(`[StartSession] Lock negado para whatsappId=${whatsapp.id}; outra instância controla a sessão.`);
        return;
      }

      await whatsapp.update({ status: "OPENING" });

      try {
        // Criar adapter da API oficial
        const adapter = await WhatsAppFactory.createAdapter(whatsapp);

        // Inicializar (verifica credenciais e conecta)
        await adapter.initialize();

        // Registrar callback de conexão
        let lastLoggedStatus: string | null = null;
        adapter.onConnectionUpdate((status) => {
          // Evitar logs repetitivos do mesmo status
          if (status !== lastLoggedStatus) {
            logger.info(`[StartSession] Official API status changed: ${status}`);
            lastLoggedStatus = status;
          }

          // Atualizar status no banco
          if (status === "connected") {
            whatsapp.update({ status: "CONNECTED" });
          } else if (status === "disconnected") {
            whatsapp.update({ status: "DISCONNECTED" });
          }

          // Emitir evento via Socket.IO
          io.of(`/workspace-${companyId}`)
            .emit(`company-${companyId}-whatsappSession`, {
              action: "update",
              session: sanitizeWhatsapp(whatsapp)
            });
        });

        // Registrar callback de mensagens recebidas
        adapter.onMessage((message) => {
          logger.debug(`[StartSession] Mensagem recebida via Official API: ${message.id}`);
          // O processamento da mensagem será feito pelo webhook handler
        });

        // Atualizar status
        await whatsapp.update({
          status: "CONNECTED",
          number: adapter.getPhoneNumber()
        });

        logger.info(`[StartSession] Official API conectada: ${adapter.getPhoneNumber()}`);

        // Emitir evento de conexão
        io.of(`/workspace-${companyId}`)
          .emit(`company-${companyId}-whatsappSession`, {
            action: "update",
            session: sanitizeWhatsapp(whatsapp)
          });

      } catch (err) {
        throw err;
      }

    } else {
      throw new Error(`Tipo de canal não suportado: ${channelType}`);
    }

  } catch (err: any) {
    Sentry.captureException(err);
    logger.error(`[StartSession] Erro ao iniciar sessão: ${err.message}`);
    await releaseWbotLock(whatsapp.id);

    // Atualizar status de erro
    await whatsapp.update({ status: "DISCONNECTED" });

    // Emitir evento de erro
    io.of(`/workspace-${companyId}`)
      .emit(`company-${companyId}-whatsappSession`, {
        action: "update",
        session: sanitizeWhatsapp(whatsapp)
      });

    throw err;
  }
};

/**
 * Para manter compatibilidade, exportar também a versão original
 * Apenas delega para a versão unificada
 */
export const StartWhatsAppSession = StartWhatsAppSessionUnified;

export default StartWhatsAppSession;
