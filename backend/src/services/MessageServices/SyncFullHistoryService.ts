import Ticket from "../../models/Ticket";
import Whatsapp from "../../models/Whatsapp";
import Contact from "../../models/Contact";
import { getWbotOrRecover } from "../../libs/wbot";
import { getIO } from "../../libs/socket";
import logger from "../../utils/logger";
import { queueImportHistory, importHistoryQueue } from "./ImportHistoryQueue";

interface SyncFullHistoryParams {
  whatsappId: number;
  companyId: number;
  periodMonths?: number; // 0 = completo, 1, 3, 6 meses
  downloadMedia?: boolean;
}

interface SyncProgress {
  whatsappId: number;
  status: "preparing" | "syncing" | "completed" | "error";
  totalTickets: number;
  processedTickets: number;
  currentTicketId: number | null;
  currentTicketName: string | null;
  startedAt: Date;
  estimatedTimeRemaining?: number;
  error?: string;
}

// Map para rastrear progresso de sync por whatsappId
const syncProgressMap = new Map<number, SyncProgress>();

// TicketIds aguardando conclusão dos jobs de import por whatsappId.
// Quando o set esvazia, o sync realmente terminou (fase de enfileiramento E
// processamento dos jobs), não apenas o loop de enqueue.
const pendingTicketsMap = new Map<number, Set<number>>();

// Flag de cancelamento cooperativo por whatsappId
const cancelRequestedMap = new Map<number, boolean>();

/**
 * Retorna o progresso atual de um sync
 */
export const getSyncProgress = (whatsappId: number): SyncProgress | null => {
  return syncProgressMap.get(whatsappId) || null;
};

/**
 * Solicita cancelamento cooperativo do sync de uma conexão.
 * Jobs já processados não voltam; os pendentes param de ser enfileirados.
 */
export const cancelSync = (whatsappId: number): boolean => {
  const progress = syncProgressMap.get(whatsappId);
  if (!progress || (progress.status !== "syncing" && progress.status !== "preparing")) {
    return false;
  }
  cancelRequestedMap.set(whatsappId, true);
  return true;
};

/**
 * Finaliza o sync marcando progresso como completed e limpando tracking.
 */
const finishSync = (whatsappId: number, companyId: number, processedCount: number, message: string) => {
  const progress = syncProgressMap.get(whatsappId);
  if (!progress) return;

  progress.status = "completed";
  progress.processedTickets = processedCount;
  progress.currentTicketId = null;
  progress.currentTicketName = null;
  progress.estimatedTimeRemaining = 0;
  syncProgressMap.set(whatsappId, progress);

  getIO().of(`/workspace-${companyId}`).emit(`sync-progress-${whatsappId}`, {
    action: "update",
    progress
  });

  logger.info(`[SyncFullHistory] ${message}`);

  pendingTicketsMap.delete(whatsappId);
  cancelRequestedMap.delete(whatsappId);

  // Limpar progresso após 1 hora
  setTimeout(() => {
    syncProgressMap.delete(whatsappId);
  }, 60 * 60 * 1000);
};

/**
 * Acompanha a conclusão dos jobs de import enfileirados.
 * Marca completed quando todos os tickets enfileirados terminarem
 * (completed ou failed contam como processados — falhas ficam nos logs do Bull).
 */
const trackPendingTickets = (whatsappId: number, companyId: number): void => {
  const pending = pendingTicketsMap.get(whatsappId);
  if (!pending || pending.size === 0) {
    const progress = syncProgressMap.get(whatsappId);
    finishSync(whatsappId, companyId, progress?.totalTickets || 0,
      `[SyncFullHistory] Sync concluído para whatsappId=${whatsappId}`);
    return;
  }

  const onSettled = (job: any) => {
    const ticketId = job?.data?.ticketId;
    if (ticketId === undefined || !pending.has(Number(ticketId))) return;

    pending.delete(Number(ticketId));

    const progress = syncProgressMap.get(whatsappId);
    if (progress) {
      progress.processedTickets = progress.totalTickets - pending.size;
      progress.estimatedTimeRemaining = pending.size * 30; // ~30s médio por ticket
      syncProgressMap.set(whatsappId, progress);

      if (progress.processedTickets % 5 === 0 || pending.size === 0) {
        getIO().of(`/workspace-${companyId}`).emit(`sync-progress-${whatsappId}`, {
          action: "update",
          progress
        });
      }
    }

    if (pending.size === 0) {
      importHistoryQueue.off("completed", onSettled);
      importHistoryQueue.off("failed", onSettled);
      clearTimeout(safetyTimer);
      finishSync(whatsappId, companyId, progress?.totalTickets || 0,
        `[SyncFullHistory] Todos os ${progress?.totalTickets || 0} jobs de import concluídos para whatsappId=${whatsappId}`);
    }
  };

  importHistoryQueue.on("completed", onSettled);
  importHistoryQueue.on("failed", onSettled);

  // Safety: se algum job ficar preso para sempre, encerra o tracking em 6h
  const safetyTimer = setTimeout(() => {
    importHistoryQueue.off("completed", onSettled);
    importHistoryQueue.off("failed", onSettled);
    const progress = syncProgressMap.get(whatsappId);
    finishSync(whatsappId, companyId, progress?.processedTickets || 0,
      `[SyncFullHistory] Safety timeout (6h) — encerrando tracking com ${pending.size} tickets pendentes para whatsappId=${whatsappId}`);
  }, 6 * 60 * 60 * 1000);
  safetyTimer.unref?.();
};

/**
 * Serviço para sincronizar histórico completo de forma organizada
 * 
 * Estratégia:
 * 1. Valida a requisição (tenant, conexão, sessão) de forma síncrona
 * 2. Enfileira um job de import por ticket (a fila Bull serializa a execução)
 * 3. Retorna imediatamente — o loop roda em background e o progresso real
 *    é acompanhado pelos eventos da fila + emitido via Socket.IO
 */
const SyncFullHistoryService = async ({
  whatsappId,
  companyId,
  periodMonths = 0,
  downloadMedia = false
}: SyncFullHistoryParams): Promise<{ success: boolean; message: string; totalTickets: number }> => {
  const io = getIO();
  const namespace = `/workspace-${companyId}`;

  logger.info(`[SyncFullHistory] Iniciando sync para whatsappId=${whatsappId}, periodMonths=${periodMonths}`);

  // Verificar se já existe sync em andamento (preparing OU syncing)
  const existingProgress = syncProgressMap.get(whatsappId);
  if (existingProgress && (existingProgress.status === "syncing" || existingProgress.status === "preparing")) {
    logger.warn(`[SyncFullHistory] Sync já em andamento para whatsappId=${whatsappId}`);
    return {
      success: false,
      message: "Sincronização já em andamento",
      totalTickets: 0
    };
  }

  // Verificar se a conexão pertence à empresa (tenant isolation)
  const whatsapp = await Whatsapp.findOne({
    where: { id: whatsappId, companyId }
  });
  if (!whatsapp) {
    return {
      success: false,
      message: "Conexão não encontrada",
      totalTickets: 0
    };
  }

  if (whatsapp.status !== "CONNECTED") {
    return {
      success: false,
      message: "Conexão não está ativa",
      totalTickets: 0
    };
  }

  if (whatsapp.channelType === "official") {
    return {
      success: false,
      message: "API Oficial não suporta sync de histórico",
      totalTickets: 0
    };
  }

  // Verificar se o socket está funcional
  const wbot = await getWbotOrRecover(whatsappId, 10000);
  if (!wbot) {
    return {
      success: false,
      message: "Sessão WhatsApp não disponível",
      totalTickets: 0
    };
  }

  // Contagem rápida para a resposta HTTP imediata
  const totalTickets = await Ticket.count({
    where: { whatsappId, companyId }
  });

  // Inicializar progresso
  const progress: SyncProgress = {
    whatsappId,
    status: "preparing",
    totalTickets,
    processedTickets: 0,
    currentTicketId: null,
    currentTicketName: null,
    startedAt: new Date()
  };
  syncProgressMap.set(whatsappId, progress);
  pendingTicketsMap.set(whatsappId, new Set());
  cancelRequestedMap.set(whatsappId, false);

  io.of(namespace).emit(`sync-progress-${whatsappId}`, {
    action: "update",
    progress
  });

  if (totalTickets === 0) {
    finishSync(whatsappId, companyId, 0, `[SyncFullHistory] Nenhum ticket para whatsappId=${whatsappId}`);
    return {
      success: true,
      message: "Nenhum ticket encontrado para sincronizar",
      totalTickets: 0
    };
  }

  // Loop em background: enfileira os jobs e acompanha a conclusão real.
  // Não bloqueia a resposta HTTP (o frontend acompanha via sync-progress).
  (async () => {
    try {
      const tickets = await Ticket.findAll({
        where: { whatsappId, companyId },
        attributes: ["id", "status", "updatedAt", "contactId"],
        include: [
          {
            model: Contact,
            as: "contact",
            attributes: ["id", "name", "number"]
          }
        ],
        order: [["updatedAt", "DESC"]]
      });

      progress.status = "syncing";
      syncProgressMap.set(whatsappId, progress);

      io.of(namespace).emit(`sync-progress-${whatsappId}`, {
        action: "update",
        progress
      });

      logger.info(`[SyncFullHistory] Enfileirando ${tickets.length} tickets para whatsappId=${whatsappId}`);

      const pending = pendingTicketsMap.get(whatsappId)!;

      for (const ticket of tickets) {
        // Cancelamento cooperativo
        if (cancelRequestedMap.get(whatsappId) || !syncProgressMap.has(whatsappId)) {
          logger.info(`[SyncFullHistory] Sync cancelado para whatsappId=${whatsappId}`);
          // Se não havia nada enfileirado ainda, encerrar já
          if (pending.size === 0) {
            finishSync(whatsappId, companyId, 0, `[SyncFullHistory] Sync cancelado para whatsappId=${whatsappId}`);
          }
          return;
        }

        progress.currentTicketId = ticket.id;
        progress.currentTicketName = ticket.contact?.name || ticket.contact?.number || `Ticket ${ticket.id}`;
        syncProgressMap.set(whatsappId, progress);

        pending.add(ticket.id);

        try {
          await queueImportHistory({
            ticketId: ticket.id,
            companyId,
            periodMonths,
            downloadMedia,
            requestedBy: "sync_full_history"
          });
        } catch (err: any) {
          logger.warn(`[SyncFullHistory] Erro ao adicionar ticket ${ticket.id} à fila: ${err?.message}`);
          pending.delete(ticket.id);
        }
      }

      logger.info(`[SyncFullHistory] ${pending.size} jobs enfileirados para whatsappId=${whatsappId}. Acompanhando conclusão.`);

      // Acompanhar a conclusão real dos jobs (completed marca só quando drenar)
      trackPendingTickets(whatsappId, companyId);

    } catch (err: any) {
      logger.error(`[SyncFullHistory] Erro no sync para whatsappId=${whatsappId}: ${err?.message}`);

      const p = syncProgressMap.get(whatsappId);
      if (p) {
        p.status = "error";
        p.error = err?.message || "Erro desconhecido";
        syncProgressMap.set(whatsappId, p);

        io.of(namespace).emit(`sync-progress-${whatsappId}`, {
          action: "update",
          progress: p
        });

        // Erro também limpa a entrada para não travar syncs futuros
        setTimeout(() => syncProgressMap.delete(whatsappId), 5 * 60 * 1000);
      }
      pendingTicketsMap.delete(whatsappId);
      cancelRequestedMap.delete(whatsappId);
    }
  })();

  return {
    success: true,
    message: `Sincronização iniciada para ${totalTickets} tickets`,
    totalTickets
  };
};

export default SyncFullHistoryService;
