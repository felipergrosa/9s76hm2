import AppError from "../../errors/AppError";
import formatBody from "../../helpers/Mustache";
import Ticket from "../../models/Ticket";
import EnsureOfficialSessionWindow from "../MetaServices/EnsureOfficialSessionWindow";
import GetApprovedTemplates from "../MetaServices/GetApprovedTemplates";
import SendTemplateToContact from "../MetaServices/SendTemplateToContact";
import SendWhatsAppMessage from "../WbotServices/SendWhatsAppMessage";

// Template usado quando a janela de 24h está fechada. Cada template pertence a
// uma conta da Meta, por isso a escolha é por conexão (chave = whatsappId).
export interface WindowTemplate {
  templateName: string;
  languageCode?: string;
  variablesConfig?: Record<string, any>;
}

export type BulkSendOutcome = "message" | "template" | "duplicate";

interface SenderOptions {
  companyId: number;
  body: string;
  windowTemplates?: Record<string, WindowTemplate>;
  // Intervalo entre envios na mesma conexão Baileys
  gapMs?: () => number;
}

const OFFLINE_ERROR = "Conexão WhatsApp desconectada";

// ponytail: 1,5–3,5s fixos entre mensagens reduzem o risco de bloqueio do
// número; levar para a configuração da conexão se alguém precisar ajustar.
const defaultGap = () => 1500 + Math.random() * 2000;

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * Envia a mesma mensagem para vários tickets do processamento em massa.
 * A função retornada lança erro com o motivo quando o ticket não recebe nada.
 */
export const createBulkMessageSender = ({
  companyId,
  body,
  windowTemplates = {},
  gapMs = defaultGap
}: SenderOptions) => {
  const baileysChain = new Map<number, Promise<void>>();
  const offlineConnections = new Set<number>();
  const contacted = new Set<string>();
  const templateChecks = new Map<number, Promise<boolean>>();

  // allowedTemplates guarda IDs da Meta e a tela só filtra a lista: a regra do
  // admin precisa valer aqui também. Uma consulta por conexão em cada lote.
  const isTemplateAllowed = (ticket: Ticket, template: WindowTemplate) => {
    const allowed = ticket.whatsapp?.allowedTemplates;
    if (!Array.isArray(allowed) || allowed.length === 0) return Promise.resolve(true);

    if (!templateChecks.has(ticket.whatsappId)) {
      templateChecks.set(
        ticket.whatsappId,
        GetApprovedTemplates({ whatsappId: ticket.whatsappId, companyId }).then(list =>
          list.some(
            t =>
              t.name === template.templateName &&
              t.language === (template.languageCode || "pt_BR") &&
              allowed.includes(t.id)
          )
        )
      );
    }
    return templateChecks.get(ticket.whatsappId);
  };

  // Renderiza antes do envio: o histórico do Baileys salva o body recebido, e
  // sem isso o chat mostraria "{{name}}" em vez do nome.
  const sendText = (ticket: Ticket) =>
    SendWhatsAppMessage({ body: formatBody(body, ticket), ticket });

  const sendOfficial = async (ticket: Ticket): Promise<BulkSendOutcome> => {
    try {
      await EnsureOfficialSessionWindow(ticket);
    } catch (err) {
      // AppError = janela fechada; qualquer outro erro é falha real (ex.: banco)
      if (!(err instanceof AppError)) throw err;

      const template = windowTemplates[String(ticket.whatsappId)];
      if (!template?.templateName) {
        throw new AppError(
          "Fora da janela de 24h da API Oficial — selecione um template aprovado"
        );
      }

      if (!(await isTemplateAllowed(ticket, template))) {
        throw new AppError("Template não permitido nesta conexão", 403);
      }

      await SendTemplateToContact({
        whatsappId: ticket.whatsappId,
        contactId: ticket.contactId,
        companyId,
        userId: null, // não reatribui o ticket a quem disparou o envio
        templateName: template.templateName,
        languageCode: template.languageCode,
        variablesConfig: template.variablesConfig,
        ticketId: ticket.id
      });
      return "template";
    }

    await sendText(ticket);
    return "message";
  };

  // Um envio por vez em cada conexão: disparo paralelo no mesmo número é o
  // padrão que o WhatsApp bloqueia.
  const sendBaileys = (ticket: Ticket): Promise<BulkSendOutcome> => {
    const connectionId = ticket.whatsappId;
    const previous = baileysChain.get(connectionId) || Promise.resolve();

    const current = previous.then(async (): Promise<BulkSendOutcome> => {
      // Cada tentativa em conexão caída espera 30s; a primeira falha basta
      if (offlineConnections.has(connectionId)) throw new AppError(OFFLINE_ERROR);
      try {
        await sendText(ticket);
        return "message";
      } catch (err: any) {
        if (err?.message === "ERR_WAPP_NOT_INITIALIZED") {
          offlineConnections.add(connectionId);
          throw new AppError(OFFLINE_ERROR);
        }
        throw err;
      }
    });

    baileysChain.set(
      connectionId,
      current.then(
        () => sleep(gapMs()),
        () => undefined
      )
    );
    return current;
  };

  return async (ticket: Ticket): Promise<BulkSendOutcome> => {
    if (ticket.channel && ticket.channel !== "whatsapp") {
      throw new AppError(`Envio em massa não disponível para o canal ${ticket.channel}`);
    }
    if (!ticket.whatsappId) {
      throw new AppError("Ticket sem conexão WhatsApp");
    }

    // Vários tickets do mesmo contato (comum em "Fechado"): só um envio
    const contactKey = `${ticket.contactId}:${ticket.whatsappId}`;
    if (contacted.has(contactKey)) return "duplicate";
    contacted.add(contactKey);

    return ticket.whatsapp?.channelType === "official"
      ? sendOfficial(ticket)
      : sendBaileys(ticket);
  };
};
