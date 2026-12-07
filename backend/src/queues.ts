import * as Sentry from "@sentry/node";
import BullQueue from "bull";
import { MessageData, SendMessage } from "./helpers/SendMessage";
import Whatsapp from "./models/Whatsapp";
import logger from "./utils/logger";
import moment from "moment";
import Schedule from "./models/Schedule";
import { Op, QueryTypes, Sequelize } from "sequelize";
import GetDefaultWhatsApp from "./helpers/GetDefaultWhatsApp";
import Campaign from "./models/Campaign";
import Queues from "./models/Queue";
import ContactList from "./models/ContactList";
import ContactListItem from "./models/ContactListItem";
import { isEmpty, isNil, isArray } from "lodash";
import CampaignSetting from "./models/CampaignSetting";
import CampaignShipping from "./models/CampaignShipping";
import GetWhatsappWbot from "./helpers/GetWhatsappWbot";
import sequelize from "./database";
import { getMessageOptions } from "./services/WbotServices/SendWhatsAppMedia";
import { getIO } from "./libs/socket";
import path from "path";
import fs from "fs";
import User from "./models/User";
import Company from "./models/Company";
import Contact from "./models/Contact";
import Queue from "./models/Queue";
import { ClosedAllOpenTickets } from "./services/WbotServices/wbotClosedTickets";
import Ticket from "./models/Ticket";
import ShowContactService from "./services/ContactServices/ShowContactService";
import UserQueue from "./models/UserQueue";
import ShowTicketService from "./services/TicketServices/ShowTicketService";
import SendWhatsAppMessage from "./services/WbotServices/SendWhatsAppMessage";
import UpdateTicketService from "./services/TicketServices/UpdateTicketService";
import { addSeconds, differenceInSeconds } from "date-fns";
import { GetWhatsapp } from "./helpers/GetWhatsapp";
import { safeNormalizePhoneNumber } from "./utils/phone";
import { signPublicMediaUrl } from "./utils/publicMediaAccess";
import { sendFacebookMessageMedia } from "./services/FacebookServices/sendFacebookMessageMedia";
import sendFaceMessage from "./services/FacebookServices/sendFacebookMessage";
import SendWhatsAppMedia from "./services/WbotServices/SendWhatsAppMedia";
import SendWhatsAppMessageUnified from "./services/WbotServices/SendWhatsAppMessageUnified";
import Message from "./models/Message";
import { verifyMessage, verifyMediaMessage } from "./services/WbotServices/wbotMessageListener";

const CronJob = require('cron').CronJob;
import CompaniesSettings from "./models/CompaniesSettings";
import FindOrCreateTicketService from "./services/TicketServices/FindOrCreateTicketService";
import CreateTicketService from "./services/TicketServices/CreateTicketService";
import CreateLogTicketService from "./services/TicketServices/CreateLogTicketService";
import formatBody from "./helpers/Mustache";
import TicketTag from "./models/TicketTag";
import Tag from "./models/Tag";
import ContactTag from "./models/ContactTag";
import Plan from "./models/Plan";
import GetWhatsAppAdapter from "./helpers/GetWhatsAppAdapter";
import { clearCampaignMarkerTags } from "./helpers/removeCampaignMarkerTags";
import { extractMetaErrorDetail } from "./helpers/metaErrorCodes";
import SendTemplateToContact from "./services/MetaServices/SendTemplateToContact";
import WhatsappTemplate from "./models/WhatsappTemplate";
import GetTemplateDefinition from "./services/MetaServices/GetTemplateDefinition";
import { getSendCostBrl, SyncAllWabaPricing } from "./services/MetaServices/WabaPricingService";
import { sendPendingCtwaConversions } from "./services/AdsServices/CtwaAttributionService";
import MapTemplateParameters from "./services/MetaServices/MapTemplateParameters";
import CreateMessageService from "./services/MessageServices/CreateMessageService";
import { buildOfficialPreviewData } from "./utils/officialMessagePreview";
import { setupEmailCampaignProcessors, scheduleEmailCampaignVerification } from "./queues/EmailCampaignQueue";
import { setupDripSequenceProcessors, scheduleDripSequenceVerification } from "./queues/DripSequenceQueue";
import { setupFlowResumeProcessors } from "./queues/FlowResumeQueue";
import { setupMetaAutomationProcessors } from "./queues/MetaAutomationQueue";
import { startOfficialWebhookQueue } from "./queues/OfficialWebhookQueue";
import runMetaTokenHealthCheck from "./jobs/MetaTokenHealthCheckJob";

const connection = process.env.REDIS_URI || "";
const limiterMax = process.env.REDIS_OPT_LIMITER_MAX || 1;
const limiterDuration = process.env.REDIS_OPT_LIMITER_DURATION || 3000;
const positiveRateLimit = (value: string | undefined, fallback: number): number => {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};

// Controle de backoff por conexão (whatsappId) em memória
type BackoffState = { count: number; lastErrorAt: number; pausedUntil?: number };
const backoffMap: Map<number, BackoffState> = new Map();
// Controle de pacing por conexão (whatsappId) em memória
type PacingState = { lastSentAt?: number; blockedUntil?: number; sentSinceLonger: number };
const pacingMap: Map<number, PacingState> = new Map();

// =============================================================================
// Throttle de eventos Socket.IO "company-X-campaign"
// Antes: cada DispatchCampaign fazia broadcast do registro completo da campanha
// por mensagem enviada (1 job = 1 contato = 1 emit) → rajada de emits por segundo.
// Agora: no máximo 1 emit a cada 500ms por campanha (leading + trailing).
// Emissões suprimidas são reenviadas ao fim da janela com o payload mais recente,
// garantindo que estados finais (ex.: FINALIZADA) sempre cheguem ao frontend.
// =============================================================================
const CAMPAIGN_EMIT_INTERVAL_MS = 500;
interface CampaignEmitState {
  lastEmit: number;
  timer: NodeJS.Timeout | null;
  companyId: number;
  campaign: any;
}
const campaignEmitState = new Map<number, CampaignEmitState>();

// Limpeza periódica: remove entradas de campanhas inativas (sem timer pendente)
const campaignEmitSweep = setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of campaignEmitState.entries()) {
    if (!entry.timer && now - entry.lastEmit > 60000) {
      campaignEmitState.delete(key);
    }
  }
}, 60000);
campaignEmitSweep.unref?.();

function emitCampaignUpdateThrottled(companyId: number, campaign: any): void {
  const campaignId = Number(campaign?.id);
  if (!campaignId) return;

  const now = Date.now();
  let entry = campaignEmitState.get(campaignId);
  if (!entry) {
    entry = { lastEmit: 0, timer: null, companyId, campaign };
    campaignEmitState.set(campaignId, entry);
  }
  // Guarda sempre a referência mais recente: emit usa o estado atualizado da campanha
  entry.companyId = companyId;
  entry.campaign = campaign;

  // Leading: fora da janela → emite imediatamente
  if (now - entry.lastEmit >= CAMPAIGN_EMIT_INTERVAL_MS) {
    entry.lastEmit = now;
    getIO()
      .of(`/workspace-${entry.companyId}`)
      .emit(`company-${entry.companyId}-campaign`, {
        action: "update",
        record: entry.campaign
      });
    return;
  }

  // Trailing: dentro da janela → agenda uma emissão com o payload mais recente
  if (!entry.timer) {
    const delay = CAMPAIGN_EMIT_INTERVAL_MS - (now - entry.lastEmit);
    entry.timer = setTimeout(() => {
      const e = campaignEmitState.get(campaignId);
      if (!e) return;
      e.timer = null;
      e.lastEmit = Date.now();
      getIO()
        .of(`/workspace-${e.companyId}`)
        .emit(`company-${e.companyId}-campaign`, {
          action: "update",
          record: e.campaign
        });
    }, delay);
    entry.timer.unref?.();
  }
}

interface ProcessCampaignData {
  id: number;
  delay: number;
}

interface CampaignSettings {
  messageInterval: number;
  longerIntervalAfter: number;
  greaterInterval: number;
  variables: any[];
}

interface PrepareContactData {
  contactId: number;
  campaignId: number;
  delay: number;
  variables: any[];
  campaignData?: CampaignData; // Dados serializados da campanha (evita consulta ao banco)
}

interface DispatchCampaignData {
  campaignId: number;
  campaignShippingId: number;
  contactListItemId: number;
  selectedWhatsappId?: number;
  campaignData?: CampaignData; // Dados serializados da campanha (evita consulta ao banco)
}

// Dados serializáveis da campanha - passados via job para evitar consultas repetidas ao banco
interface CampaignData {
  id: number;
  companyId: number;
  contactListId: number;
  whatsappId: number;
  queueId: number | null;
  userId: number | null;
  userIds: string | null;
  status: string;
  scheduledAt: Date | string | null;
  recurrence: string | null;
  recurrenceEndAt: Date | string | null;
  confirmation: boolean;
  dispatchStrategy: string | null;
  allowedWhatsappIds: string | null;
  tagListId: number | null;
  negativeTagListIds: string | null;
  campaignTagId: number | null;
  kanbanLaneId: number | null;
  statusTicket: string | null;
  // Mensagens
  message1: string | null;
  message2: string | null;
  message3: string | null;
  message4: string | null;
  message5: string | null;
  confirmationMessage1: string | null;
  confirmationMessage2: string | null;
  confirmationMessage3: string | null;
  confirmationMessage4: string | null;
  confirmationMessage5: string | null;
  // Mídia global
  mediaPath: string | null;
  mediaName: string | null;
  // Mídia por mensagem
  mediaUrl1: string | null;
  mediaName1: string | null;
  mediaUrl2: string | null;
  mediaName2: string | null;
  mediaUrl3: string | null;
  mediaName3: string | null;
  mediaUrl4: string | null;
  mediaName4: string | null;
  mediaUrl5: string | null;
  mediaName5: string | null;
  // Meta Template (API Oficial)
  metaTemplateName: string | null;
  metaTemplateVariables: any;
}

interface CapBackoffSettings {
  capHourly: number; // mensagens/hora por conexão
  capDaily: number;  // mensagens/dia por conexão
  backoffErrorThreshold: number; // nº de erros consecutivos para acionar pausa
  backoffPauseMinutes: number;   // minutos de pausa quando atingir o threshold
}

interface IntervalSettings {
  messageIntervalMs: number;      // intervalo mínimo entre envios por conexão
  longerIntervalAfter: number;    // após X mensagens, aplicar pausa maior
  greaterIntervalMs: number;      // duração da pausa maior
}

/**
 * Determina o usuário correto para atribuir o ticket baseado nas tags do contato
 * Lógica de tags hierárquicas:
 * - # (1x) = Tag Pessoal (obrigatória) - Ex: #NOME-USUARIO
 * - ## (2x) = Grupo (complementar) - Ex: ##CLIENTES
 * - ### (3x) = Região (complementar) - Ex: ###REGIAO-NORTE
 * - Sem # = Transacional (não afeta permissões)
 * 
 * Se o contato tem a tag pessoal de um usuário, atribui a ele.
 * Se não tem nenhuma tag pessoal, retorna null (ticket fica sem usuário específico).
 * 
 * ADMIN: Usuários com profile="admin" veem todos os tickets independente das tags.
 * Se houver um admin na lista e nenhum match de tag, o ticket vai para o admin.
 */
async function getUserIdByContactTags(
  contactId: number,
  userIds: number[],
  companyId: number
): Promise<number | null> {
  if (!userIds || userIds.length === 0) {
    return null;
  }

  // Se só tem um usuário, retorna ele diretamente
  if (userIds.length === 1) {
    return userIds[0];
  }

  try {
    // Buscar usuários com profile e allowedContactTags (lista de IDs de tags de permissão)
    const users = await User.findAll({
      where: {
        id: { [Op.in]: userIds },
        companyId
      },
      attributes: ["id", "name", "profile", "allowedContactTags"]
    });

    // Separar admins dos usuários normais
    const adminUsers = users.filter((u: any) => u.profile === "admin");
    const normalUsers = users.filter((u: any) => u.profile !== "admin");

    // Pré-carrega todas as tags de permissão referenciadas em allowedContactTags
    const allAllowedTagIds = new Set<number>();
    for (const u of users as any[]) {
      const allowed = Array.isArray(u.allowedContactTags)
        ? (u.allowedContactTags as number[])
        : [];
      for (const tagId of allowed) {
        if (Number.isInteger(tagId)) {
          allAllowedTagIds.add(tagId);
        }
      }
    }

    const userPermissionTags: any[] = allAllowedTagIds.size
      ? await Tag.findAll({
        where: {
          companyId,
          id: { [Op.in]: Array.from(allAllowedTagIds) },
          name: { [Op.like]: '#%' } // Apenas tags que começam com #
        },
        attributes: ["id", "name"]
      })
      : [];

    const tagById = new Map<number, any>();
    for (const t of userPermissionTags) {
      tagById.set(t.id, t);
    }

    // Buscar tags do contato (apenas tags pessoais que começam com #)
    const contactTags = await Tag.findAll({
      include: [{
        model: Contact,
        as: "contacts",
        where: { id: contactId },
        attributes: []
      }],
      where: {
        companyId,
        name: { [Op.like]: '#%' }  // Apenas tags que começam com #
      },
      attributes: ["id", "name"]
    });

    // Se contato não tem tags pessoais
    if (contactTags.length === 0) {
      // Se tem admin na lista, atribui ao primeiro admin
      if (adminUsers.length > 0) {
        logger.info(`[getUserIdByContactTags] Contato ${contactId} sem tags, atribuindo ao admin ${adminUsers[0].name} (${adminUsers[0].id})`);
        return adminUsers[0].id;
      }
      // Senão, ticket fica sem usuário específico (visível a todos)
      logger.info(`[getUserIdByContactTags] Contato ${contactId} sem tags pessoais, ticket ficará sem usuário específico`);
      return null;
    }

    // Primeiro, tentar match com usuários normais (não-admin)
    for (const user of normalUsers) {
      const allowed = Array.isArray((user as any).allowedContactTags)
        ? ((user as any).allowedContactTags as number[])
        : [];

      // Tags carregadas para este usuário a partir de allowedContactTags
      const userTags = allowed
        .map(id => tagById.get(id))
        .filter((t: any) => !!t);

      // Buscar tags pessoais do usuário (começam com # mas não com ##)
      const userPersonalTags = userTags.filter((t: any) =>
        t.name.startsWith('#') && !t.name.startsWith('##')
      );

      // Verificar se alguma tag pessoal do contato corresponde à tag pessoal do usuário
      for (const contactTag of contactTags) {
        // Tag pessoal do contato (começa com # mas não com ##)
        if (contactTag.name.startsWith('#') && !contactTag.name.startsWith('##')) {
          for (const userTag of userPersonalTags) {
            if (contactTag.name.toLowerCase() === userTag.name.toLowerCase()) {
              logger.info(`[getUserIdByContactTags] Contato ${contactId} tem tag "${contactTag.name}" do usuário ${user.name} (${user.id})`);
              return user.id;
            }
          }
        }
      }
    }

    // Se não encontrou match com usuários normais, verificar se tem admin
    if (adminUsers.length > 0) {
      // Admin vê todos - atribui ao primeiro admin da lista
      logger.info(`[getUserIdByContactTags] Contato ${contactId} sem match de tag, atribuindo ao admin ${adminUsers[0].name} (${adminUsers[0].id})`);
      return adminUsers[0].id;
    }

    // Nenhum usuário corresponde às tags do contato e não tem admin
    logger.info(`[getUserIdByContactTags] Contato ${contactId} tem tags mas nenhuma corresponde aos usuários selecionados`);
    return null;

  } catch (error: any) {
    logger.error(`[getUserIdByContactTags] Erro ao buscar tags: ${error.message}`);
    return userIds[0]; // Fallback: primeiro usuário da lista
  }
}

export const userMonitor = new BullQueue("UserMonitor", connection);
export const scheduleMonitor = new BullQueue("ScheduleMonitor", connection);
export const sendScheduledMessages = new BullQueue("SendSacheduledMessages", connection);
export const campaignQueue = new BullQueue("CampaignQueue", connection);
export const queueMonitor = new BullQueue("QueueMonitor", connection);
export const validateWhatsappContactsQueue = new BullQueue("ValidateWhatsappContacts", connection);
export const sessionWindowRenewalQueue = new BullQueue(`${process.env.DB_NAME || "whaticket"}-SessionWindowRenewal`, connection);
export const contactAvatarQueue = new BullQueue("ContactAvatarQueue", connection);
// Jobs longos (Puppeteer): lock/stall tolerantes a execuções de vários minutos
export const leadScraperQueue = new BullQueue("LeadScraperQueue", connection, {
  settings: {
    stalledInterval: 300000,
    maxStalledCount: 1,
    lockDuration: 600000
  }
});
// Envio em lote de leads importados para o ERP (webhook n8n)
export const leadExportQueue = new BullQueue("LeadExportQueue", connection);

// Fila para mensagens Baileys (concurrency=1 - protege WebSocket único)
export const baileysMessageQueue = new BullQueue("BaileysMessageQueue", connection, {
  limiter: {
    max: limiterMax as number,
    duration: limiterDuration as number
  }
});

// Fila para mensagens API Oficial (concurrency=10 - HTTP pode processar em paralelo)
export const officialMessageQueue = new BullQueue("OfficialMessageQueue", connection, {
  limiter: {
    max: (limiterMax as number) * 10, // API Oficial pode processar mais mensagens
    duration: limiterDuration as number
  }
});

// Limites por conexão evitam que um pico no chat sature o socket ou a Cloud API.
export const baileysChatQueue = new BullQueue("BaileysChatQueue", connection, {
  limiter: {
    max: positiveRateLimit(process.env.BAILEYS_CHAT_LIMIT_PER_SECOND, 5),
    duration: 1000,
    groupKey: "whatsappId"
  }
});
export const officialChatQueue = new BullQueue("OfficialChatQueue", connection, {
  limiter: {
    max: positiveRateLimit(process.env.WABA_CHAT_LIMIT_PER_SECOND, 20),
    duration: 1000,
    groupKey: "whatsappId"
  }
});

export const messageQueue = baileysMessageQueue;

let isProcessing = false;

async function handleSendMessage(job) {
  try {
    const { data } = job;

    const whatsapp = await Whatsapp.findByPk(data.whatsappId);

    if (whatsapp === null) {
      throw Error("Whatsapp não identificado");
    }

    const messageData: MessageData = data.data;

    // Garantir que body seja string
    if (messageData && typeof messageData.body === 'object') {
      messageData.body = JSON.stringify(messageData.body);
    }

    if (data.ticketId) {
      const ticket = await ShowTicketService(data.ticketId, messageData.companyId || whatsapp.companyId);
      await SendWhatsAppMessageUnified({
        body: (messageData as any).body,
        ticket,
        quotedMsg: (messageData as any).quotedMsg,
        vCard: (messageData as any).vCard
      });
      return;
    }

    await SendMessage(whatsapp, messageData);
  } catch (e: any) {
    Sentry.captureException(e);
    logger.error("MessageQueue -> SendMessage: error", e.message);
    throw e;
  }
}

async function handleVerifySchedules(job) {
  try {
    // CORREÇÃO: Buscar agendamentos que:
    // 1. Já passaram do horário (atrasados) OU
    // 2. Estão dentro dos próximos 2 minutos
    // Isso evita perder agendamentos devido a delays do cron job
    const agora = moment();
    const doisMinutosAtras = agora.clone().subtract(2, 'minutes');
    const doisMinutosFrente = agora.clone().add(2, 'minutes');

    const { count, rows: schedules } = await Schedule.findAndCountAll({
      where: {
        status: "PENDENTE",
        sentAt: null,
        sendAt: {
          [Op.gte]: doisMinutosAtras.format("YYYY-MM-DD HH:mm:ss"),
          [Op.lte]: doisMinutosFrente.format("YYYY-MM-DD HH:mm:ss")
        }
      },
      include: [{ model: Contact, as: "contact" }, { model: User, as: "user", attributes: ["name"] }],
      distinct: true,
      subQuery: false
    });

    if (count > 0) {
      schedules.map(async schedule => {
        await schedule.update({
          status: "AGENDADA"
        });
        
        // CORREÇÃO: Calcular delay baseado no horário do agendamento
        const scheduleTime = moment(schedule.sendAt);
        const now = moment();
        const delayMs = Math.max(0, scheduleTime.diff(now, 'milliseconds'));
        
        sendScheduledMessages.add(
          "SendMessage",
          { schedule },
          { delay: delayMs }
        );
        
        logger.info(`[Agendamento] ${schedule.contact.name}: envio agendado para ${delayMs}ms (${schedule.sendAt})`);
      });
    }
  } catch (e: any) {
    Sentry.captureException(e);
    logger.error("SendScheduledMessage -> Verify: error", e.message);
    throw e;
  }
}

async function handleSendScheduledMessage(job) {
  const {
    data: { schedule }
  } = job;
  let scheduleRecord: Schedule | null = null;

  try {
    scheduleRecord = await Schedule.findByPk(schedule.id);
  } catch (e) {
    Sentry.captureException(e);
    logger.info(`Erro ao tentar consultar agendamento: ${schedule.id}`);
  }

  try {
    let whatsapp

    if (!isNil(schedule.whatsappId)) {
      whatsapp = await Whatsapp.findByPk(schedule.whatsappId);
    }

    if (!whatsapp)
      whatsapp = await GetDefaultWhatsApp(schedule.companyId, schedule.whatsappId !== null ? schedule.whatsappId : null);


    // const settings = await CompaniesSettings.findOne({
    //   where: {
    //     companyId: schedule.companyId
    //   }
    // })

    let filePath = null;
    if (schedule.mediaPath) {
      filePath = path.resolve("public", `company${schedule.companyId}`, schedule.mediaPath);
    }

    let bodyMessage;

    // @ts-ignore: Unreachable code error
    if (schedule.assinar && !isNil(schedule.userId)) {
      bodyMessage = `*${schedule?.user?.name}:*\n${schedule.body.trim()}`
    } else {
      bodyMessage = schedule.body.trim();
    }

    if (schedule.templateName && whatsapp.channelType === "official") {
      // API Oficial não envia mensagem livre: agenda gravada com template
      // aprovado é disparada via SendTemplateToContact.
      const { default: SendTemplateToContact } = await import(
        "./services/MetaServices/SendTemplateToContact"
      );
      await SendTemplateToContact({
        whatsappId: whatsapp.id,
        contactId: schedule.contactId,
        companyId: schedule.companyId,
        userId: schedule.userId || null,
        queueId: schedule.queueId || undefined,
        templateName: schedule.templateName,
        languageCode: schedule.languageCode
      });
    } else if (schedule.openTicket === "enabled") {
      const ticket = await CreateTicketService({
        contactId: schedule.contactId,
        status: schedule.statusTicket,
        userId: schedule.ticketUserId || null,
        companyId: schedule.companyId,
        queueId: schedule.queueId,
        whatsappId: String(whatsapp.id)
      });

      const sentMessage = await SendMessage(whatsapp, {
        number: schedule.contact.number,
        body: `\u200e ${formatBody(bodyMessage, ticket)}`,
        mediaPath: filePath,
        companyId: schedule.companyId
      },
        schedule.contact.isGroup
      );

      if (schedule.mediaPath) {
        await verifyMediaMessage(sentMessage, ticket, ticket.contact, null, true, false, whatsapp);
      } else {
        await verifyMessage(sentMessage, ticket, ticket.contact, null, true, false);
      }
    } else {
      await SendMessage(whatsapp, {
        number: schedule.contact.number,
        body: `\u200e ${formatBody(bodyMessage)}`,
        mediaPath: filePath,
        companyId: schedule.companyId
      },
        schedule.contact.isGroup);
    }

    if (schedule.valorIntervalo > 0 && (isNil(schedule.contadorEnvio) || schedule.contadorEnvio < schedule.enviarQuantasVezes)) {
      let unidadeIntervalo;
      switch (schedule.intervalo) {
        case 1:
          unidadeIntervalo = 'days';
          break;
        case 2:
          unidadeIntervalo = 'weeks';
          break;
        case 3:
          unidadeIntervalo = 'months';
          break;
        case 4:
          unidadeIntervalo = 'minuts';
          break;
        default:
          throw new Error('Intervalo inválido');
      }

      function isDiaUtil(date) {
        const dayOfWeek = date.day();
        return dayOfWeek >= 1 && dayOfWeek <= 5; // 1 é segunda-feira, 5 é sexta-feira
      }

      function proximoDiaUtil(date) {
        let proximoDia = date.clone();
        do {
          proximoDia.add(1, 'day');
        } while (!isDiaUtil(proximoDia));
        return proximoDia;
      }

      // Função para encontrar o dia útil anterior
      function diaUtilAnterior(date) {
        let diaAnterior = date.clone();
        do {
          diaAnterior.subtract(1, 'day');
        } while (!isDiaUtil(diaAnterior));
        return diaAnterior;
      }

      const dataExistente = new Date(schedule.sendAt);
      const hora = dataExistente.getHours();
      const fusoHorario = dataExistente.getTimezoneOffset();

      // Realizar a soma da data com base no intervalo e valor do intervalo
      let novaData = new Date(dataExistente); // Clone da data existente para não modificar a original

      console.log(unidadeIntervalo)
      if (unidadeIntervalo !== "minuts") {
        novaData.setDate(novaData.getDate() + schedule.valorIntervalo * (unidadeIntervalo === 'days' ? 1 : unidadeIntervalo === 'weeks' ? 7 : 30));
      } else {
        novaData.setMinutes(novaData.getMinutes() + Number(schedule.valorIntervalo));
        console.log(novaData)
      }

      if (schedule.tipoDias === 5 && !isDiaUtil(novaData)) {
        novaData = diaUtilAnterior(novaData);
      } else if (schedule.tipoDias === 6 && !isDiaUtil(novaData)) {
        novaData = proximoDiaUtil(novaData);
      }

      novaData.setHours(hora);
      novaData.setMinutes(novaData.getMinutes() - fusoHorario);

      await scheduleRecord?.update({
        status: "PENDENTE",
        contadorEnvio: schedule.contadorEnvio + 1,
        sendAt: new Date(novaData.toISOString().slice(0, 19).replace('T', ' ')) // Mantendo o formato de hora
      })
    } else {
      await scheduleRecord?.update({
        sentAt: new Date(moment().format("YYYY-MM-DD HH:mm")),
        status: "ENVIADA"
      });
    }
    logger.info(`Mensagem agendada enviada para: ${schedule.contact.name}`);
    sendScheduledMessages.clean(15000, "completed");
  } catch (e: any) {
    Sentry.captureException(e);
    await scheduleRecord?.update({
      status: "ERRO"
    });
    logger.error("SendScheduledMessage -> SendMessage: error", e.message);
    throw e;
  }
}

async function handleVerifyCampaigns(job) {
  if (isProcessing) {
    // logger.warn('A campaign verification process is already running.');
    return;
  }

  // delay removido na v7 - implementação própria
  const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

  isProcessing = true;
  try {
    await delay(1500);

    const campaigns: { id: number; scheduledAt: string }[] =
      await sequelize.query(
        `SELECT id, "scheduledAt" FROM "Campaigns" c
        WHERE status = 'PROGRAMADA'
        AND ("scheduledAt" <= NOW() OR "scheduledAt" BETWEEN NOW() AND NOW() + INTERVAL '3 hour')`,
        { type: QueryTypes.SELECT }
      );

    if (campaigns.length > 0) {
      logger.info(`Campanhas encontradas: ${campaigns.length}`);

      const promises = campaigns.map(async (campaign) => {
        try {
          await sequelize.query(
            `UPDATE "Campaigns" SET status = 'EM_ANDAMENTO' WHERE id = ${campaign.id}`
          );

          const now = moment();
          const scheduledAt = moment(campaign.scheduledAt);
          // Se o horario ja passou, inicia imediatamente (delay = 0)
          const delay = Math.max(0, scheduledAt.diff(now, "milliseconds"));
          logger.info(
            `Campanha enviada para a fila de processamento: Campanha=${campaign.id}, Delay Inicial=${delay}${delay === 0 ? ' (inicio imediato - horario ja passou)' : ''}`
          );

          return campaignQueue.add(
            "ProcessCampaign",
            { id: campaign.id, delay },
            { priority: 3, removeOnComplete: { age: 60 * 60, count: 10 }, removeOnFail: { age: 60 * 60, count: 10 } }
          );

        } catch (err) {
          Sentry.captureException(err);
        }
      });

      await Promise.all(promises);

      logger.info('Todas as campanhas foram processadas e adicionadas à fila.');
    }
  } catch (err) {
    Sentry.captureException(err);
    logger.error(`Error processing campaigns: ${err.message}`);
  } finally {
    isProcessing = false;
  }
}

// Cache em memória para campanhas - evita centenas de consultas repetidas ao banco
const campaignCache: Map<number, { data: any; expiry: number }> = new Map();
const CAMPAIGN_CACHE_TTL_MS = 60000; // 60 segundos

async function getCampaign(id) {
  // Verificar cache primeiro
  const cached = campaignCache.get(id);
  if (cached && cached.expiry > Date.now()) {
    return cached.data;
  }

  // Busca a campanha com o whatsapp para verificar o tipo de canal
  const campaign = await Campaign.findOne({
    where: { id },
    include: [
      {
        model: ContactList,
        as: "contactList",
        attributes: ["id", "name"]
        // IMPORTANTE: NÃO incluir ContactListItem aqui!
        // Estava carregando 686+ contatos repetidamente causando lentidão extrema
        // Os contatos são carregados UMA VEZ em handleProcessCampaign
      },
      {
        model: Whatsapp,
        as: "whatsapp",
        attributes: ["id", "name", "channelType"]
      }
    ]
  });

  // Salvar no cache
  if (campaign) {
    campaignCache.set(id, { data: campaign, expiry: Date.now() + CAMPAIGN_CACHE_TTL_MS });
  }

  return campaign;
}

// OTIMIZAÇÃO: Versão leve para dispatch (reduz uso de memória)
async function getCampaignLight(id) {
  const campaign = await Campaign.findByPk(id, {
    attributes: [
      'id', 'name', 'status', 'companyId', 'whatsappId', 'queueId', 'userId',
      'message1', 'message2', 'message3', 'message4', 'message5',
      'mediaPath', 'mediaName',
      'mediaUrl1', 'mediaUrl2', 'mediaUrl3', 'mediaUrl4', 'mediaUrl5',
      'mediaName1', 'mediaName2', 'mediaName3', 'mediaName4', 'mediaName5',
      'sendMediaSeparately', 'confirmation', 'statusTicket', 'campaignTagId', 'kanbanLaneId'
    ]
  });
  return campaign;
}

// Função para limpar cache de uma campanha específica (usar quando campanha for atualizada)
function invalidateCampaignCache(id: number) {
  campaignCache.delete(id);
}

// Serializa campanha para passar via job (evita consultas repetidas ao banco)
function serializeCampaign(campaign: any): CampaignData {
  return {
    id: campaign.id,
    companyId: campaign.companyId,
    contactListId: campaign.contactListId,
    whatsappId: campaign.whatsappId,
    queueId: campaign.queueId,
    userId: campaign.userId,
    userIds: campaign.userIds,
    status: campaign.status,
    scheduledAt: campaign.scheduledAt,
    recurrence: campaign.recurrence,
    recurrenceEndAt: campaign.recurrenceEndAt,
    confirmation: campaign.confirmation,
    dispatchStrategy: campaign.dispatchStrategy,
    allowedWhatsappIds: campaign.allowedWhatsappIds,
    tagListId: campaign.tagListId,
    negativeTagListIds: campaign.negativeTagListIds,
    campaignTagId: campaign.campaignTagId,
    kanbanLaneId: campaign.kanbanLaneId,
    statusTicket: campaign.statusTicket,
    // Mensagens
    message1: campaign.message1,
    message2: campaign.message2,
    message3: campaign.message3,
    message4: campaign.message4,
    message5: campaign.message5,
    confirmationMessage1: campaign.confirmationMessage1,
    confirmationMessage2: campaign.confirmationMessage2,
    confirmationMessage3: campaign.confirmationMessage3,
    confirmationMessage4: campaign.confirmationMessage4,
    confirmationMessage5: campaign.confirmationMessage5,
    // Mídia global
    mediaPath: campaign.mediaPath,
    mediaName: campaign.mediaName,
    // Mídia por mensagem
    mediaUrl1: campaign.mediaUrl1,
    mediaName1: campaign.mediaName1,
    mediaUrl2: campaign.mediaUrl2,
    mediaName2: campaign.mediaName2,
    mediaUrl3: campaign.mediaUrl3,
    mediaName3: campaign.mediaName3,
    mediaUrl4: campaign.mediaUrl4,
    mediaName4: campaign.mediaName4,
    mediaUrl5: campaign.mediaUrl5,
    mediaName5: campaign.mediaName5,
    // Meta Template (API Oficial)
    metaTemplateName: campaign.metaTemplateName,
    metaTemplateVariables: campaign.metaTemplateVariables
  };
}

function parseCampaignTagIds(value: any): number[] {
  if (value === null || value === undefined || value === "" || value === "Nenhuma") {
    return [];
  }

  let parsed = value;

  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      parsed = value.split(",");
    }
  }

  const values = Array.isArray(parsed) ? parsed : [parsed];

  return Array.from(new Set(
    values
      .map((item: any) => Number(item))
      .filter((item: number) => Number.isFinite(item) && item > 0)
  ));
}

function getContactListItemCanonicalNumber(item: any): string | null {
  if (item?.canonicalNumber) {
    return String(item.canonicalNumber);
  }

  const { canonical } = safeNormalizePhoneNumber(item?.number || "");
  return canonical || (item?.number ? String(item.number).replace(/\D/g, "") : null);
}

async function applyCampaignTagFilters(contacts: ContactListItem[], campaign: any): Promise<ContactListItem[]> {
  // CORREÇÃO: Se há lista de contatos selecionada, ignora tag positiva (fazem o mesmo trabalho)
  // Tags negativas sempre funcionam (exclusão)
  const hasContactList = campaign?.contactListId || campaign?.contactListIds;
  const positiveTagId = Number(campaign?.tagListId);
  const hasPositiveTagRaw = Number.isFinite(positiveTagId) && positiveTagId > 0;
  const hasPositiveTag = hasPositiveTagRaw && !hasContactList; // Ignora tag positiva se há lista
  const negativeTagIds = parseCampaignTagIds(campaign?.negativeTagListIds);
  
  if (hasContactList && hasPositiveTagRaw) {
    logger.info(`[ProcessCampaign] Campanha ${campaign.id} | Tag positiva ${positiveTagId} ignorada: Lista de Contatos já selecionada`);
  }
  
  const selectedTagIds = Array.from(new Set([
    ...(hasPositiveTag ? [positiveTagId] : []),
    ...negativeTagIds
  ]));

  if (selectedTagIds.length === 0 || contacts.length === 0) {
    return contacts;
  }

  const canonicalNumbers = Array.from(new Set(
    contacts
      .map(contact => getContactListItemCanonicalNumber(contact))
      .filter((value): value is string => !!value)
  ));

  if (canonicalNumbers.length === 0) {
    return hasPositiveTag ? [] : contacts;
  }

  const matchedContacts = await Contact.findAll({
    where: {
      companyId: campaign.companyId,
      canonicalNumber: { [Op.in]: canonicalNumbers }
    },
    attributes: ["id", "canonicalNumber"]
  });

  const contactIdByCanonical = new Map<string, number>();
  matchedContacts.forEach((contact: any) => {
    if (contact.canonicalNumber) {
      contactIdByCanonical.set(String(contact.canonicalNumber), contact.id);
    }
  });

  const contactIds = matchedContacts.map((contact: any) => contact.id);

  if (contactIds.length === 0) {
    return hasPositiveTag ? [] : contacts;
  }

  const contactTags = await ContactTag.findAll({
    where: {
      companyId: campaign.companyId,
      contactId: { [Op.in]: contactIds },
      tagId: { [Op.in]: selectedTagIds }
    },
    attributes: ["contactId", "tagId"]
  });

  const tagIdsByContactId = new Map<number, Set<number>>();
  contactTags.forEach((contactTag: any) => {
    if (!tagIdsByContactId.has(contactTag.contactId)) {
      tagIdsByContactId.set(contactTag.contactId, new Set<number>());
    }
    tagIdsByContactId.get(contactTag.contactId)?.add(Number(contactTag.tagId));
  });

  const filteredContacts = contacts.filter((item: any) => {
    const canonicalNumber = getContactListItemCanonicalNumber(item);
    const contactId = canonicalNumber ? contactIdByCanonical.get(canonicalNumber) : null;
    const contactTagIds = contactId ? tagIdsByContactId.get(contactId) : null;

    if (hasPositiveTag && !contactTagIds?.has(positiveTagId)) {
      return false;
    }

    if (negativeTagIds.some(tagId => contactTagIds?.has(tagId))) {
      return false;
    }

    return true;
  });

  logger.info(
    `[ProcessCampaign] Campanha ${campaign.id} | Tag positiva: ${hasContactList && hasPositiveTagRaw ? "ignorada (lista selecionada)" : (hasPositiveTag ? positiveTagId : "-")} | Tags negativas: ${negativeTagIds.join(",") || "-"} | Após filtros: ${filteredContacts.length}/${contacts.length}`
  );

  return filteredContacts;
}

async function getContact(id) {
  return await ContactListItem.findByPk(id, {
    attributes: ["id", "name", "number", "email", "isGroup", "companyId"]
  });
}

async function getSettings(campaign): Promise<CampaignSettings> {
  try {
    if (!campaign) {
      logger.error("[getSettings] Campanha nula recebida, retornando defaults.");
      return {
        messageInterval: 20,
        longerIntervalAfter: 20,
        greaterInterval: 60,
        variables: []
      };
    }

    const settings = await CampaignSetting.findAll({
      where: { companyId: campaign.companyId },
      attributes: ["key", "value"]
    });

    let messageInterval: number = 20;
    let longerIntervalAfter: number = 20;
    let greaterInterval: number = 60;
    let variables: any[] = [];

    settings.forEach(setting => {
      if (setting.key === "messageInterval") {
        messageInterval = JSON.parse(setting.value);
      }
      if (setting.key === "longerIntervalAfter") {
        longerIntervalAfter = JSON.parse(setting.value);
      }
      if (setting.key === "greaterInterval") {
        greaterInterval = JSON.parse(setting.value);
      }
      if (setting.key === "variables") {
        variables = JSON.parse(setting.value);
      }
    });

    return {
      messageInterval,
      longerIntervalAfter,
      greaterInterval,
      variables
    };

  } catch (error) {
    console.log(error);
    throw error; // rejeita a Promise com o erro original
  }
}

export function parseToMilliseconds(seconds) {
  return seconds * 1000;
}

async function sleep(seconds) {
  logger.info(
    `Sleep de ${seconds} segundos iniciado: ${moment().format("HH:mm:ss")}`
  );
  return new Promise(resolve => {
    setTimeout(() => {
      logger.info(
        `Sleep de ${seconds} segundos finalizado: ${moment().format(
          "HH:mm:ss"
        )}`
      );
      resolve(true);
    }, parseToMilliseconds(seconds));
  });
}

function getCampaignValidMessages(campaign) {
  const messages = [];

  if (!isEmpty(campaign.message1) && !isNil(campaign.message1)) {
    messages.push(campaign.message1);
  }

  if (!isEmpty(campaign.message2) && !isNil(campaign.message2)) {
    messages.push(campaign.message2);
  }

  if (!isEmpty(campaign.message3) && !isNil(campaign.message3)) {
    messages.push(campaign.message3);
  }

  if (!isEmpty(campaign.message4) && !isNil(campaign.message4)) {
    messages.push(campaign.message4);
  }

  if (!isEmpty(campaign.message5) && !isNil(campaign.message5)) {
    messages.push(campaign.message5);
  }

  return messages;
}

function getCampaignValidConfirmationMessages(campaign) {
  const messages = [];

  if (
    !isEmpty(campaign.confirmationMessage1) &&
    !isNil(campaign.confirmationMessage1)
  ) {
    messages.push(campaign.confirmationMessage1);
  }

  if (
    !isEmpty(campaign.confirmationMessage2) &&
    !isNil(campaign.confirmationMessage2)
  ) {
    messages.push(campaign.confirmationMessage2);
  }

  if (
    !isEmpty(campaign.confirmationMessage3) &&
    !isNil(campaign.confirmationMessage3)
  ) {
    messages.push(campaign.confirmationMessage3);
  }

  if (
    !isEmpty(campaign.confirmationMessage4) &&
    !isNil(campaign.confirmationMessage4)
  ) {
    messages.push(campaign.confirmationMessage4);
  }

  if (
    !isEmpty(campaign.confirmationMessage5) &&
    !isNil(campaign.confirmationMessage5)
  ) {
    messages.push(campaign.confirmationMessage5);
  }

  return messages;
}

function getProcessedMessage(msg: string, variables: any[], contact: any) {
  let finalMessage = msg || "";

  const name: string = contact?.name || "";
  const firstName: string = (name || "").trim().split(/\s+/)[0] || name;
  const email: string = contact?.email || "";
  const number: string = contact?.number || "";

  const now = moment();
  const dateStr = now.format("DD/MM/YYYY");
  const timeStr = now.format("HH:mm:ss");
  const dateTimeStr = now.format("DD/MM/YYYY HH:mm:ss");

  const hour = now.hour();
  const periodo = hour < 12 ? "manhã" : hour < 18 ? "tarde" : "noite";
  const saudacao = hour < 12 ? "Bom dia" : hour < 18 ? "Boa tarde" : "Boa noite";

  const replacements: Record<string, string> = {
    "nome": name,
    "primeiro-nome": firstName,
    "email": email,
    "numero": number,
    "data": dateStr,
    "hora": timeStr,
    "data-hora": dateTimeStr,
    "periodo-dia": periodo,
    "saudacao": saudacao,
  };

  Object.keys(replacements).forEach((key) => {
    const value = replacements[key] ?? "";
    const rx = new RegExp(`\\{${key.replace(/[-\/\\^$*+?.()|[\]{}]/g, "\\$&")}\\}`, "g");
    finalMessage = finalMessage.replace(rx, value);
  });

  try {
    if (Array.isArray(variables) && variables.length > 0 && variables[0]?.value !== '[]') {
      variables.forEach((variable: any) => {
        if (!variable?.key) return;
        const raw = String(variable.key);
        const rx = new RegExp(`\\{${raw.replace(/[-\/\\^$*+?.()|[\]{}]/g, "\\$&")}\\}`, "g");
        finalMessage = finalMessage.replace(rx, String(variable.value ?? ""));
      });
    }
  } catch { }

  // Aliases pt-BR -> chaves reais do modelo de contato
  try {
    const aliasMap: Record<string, string> = {
      "cidade": "city",
      "situacao": "situation",
      "fantasia": "fantasyName",
      "data-fundacao": "foundationDate",
      "limite-credito": "creditLimit",
      "segmento": "segment",
      "cnpj-cpf": "cpfCnpj",
      "codigo-representante": "representativeCode",
      "codigo-verificacao": "verificationCode",
    };
    if (contact && typeof contact === 'object') {
      Object.entries(aliasMap).forEach(([alias, key]) => {
        if (key in contact && contact[key] != null) {
          const value = String(contact[key]);
          const rx = new RegExp(`\\{${alias.replace(/[-\/\\^$*+?.()|[\]{}]/g, "\\$&")}\\}`, "g");
          finalMessage = finalMessage.replace(rx, value);
        }
      });
    }
  } catch { }

  try {
    const toKebab = (s: string) => s
      .replace(/([a-z])([A-Z])/g, "$1-$2")
      .replace(/[ _]+/g, "-")
      .toLowerCase();
    if (contact && typeof contact === 'object') {
      Object.keys(contact).forEach((key) => {
        const val = (contact as any)[key];
        if (val === null || val === undefined) return;
        if (["string", "number", "boolean"].includes(typeof val)) {
          const value = String(val);
          const rxKey = new RegExp(`\\{${key.replace(/[-\/\\^$*+?.()|[\]{}]/g, "\\$&")}\\}`, "g");
          finalMessage = finalMessage.replace(rxKey, value);
          const kebab = toKebab(key);
          if (kebab !== key) {
            const rxKebab = new RegExp(`\\{${kebab.replace(/[-\/\\^$*+?.()|[\]{}]/g, "\\$&")}\\}`, "g");
            finalMessage = finalMessage.replace(rxKebab, value);
          }
        }
      });
    }
  } catch { }

  return finalMessage;
}

const checkerWeek = async () => {
  const sab = moment().day() === 6;
  const dom = moment().day() === 0;

  const sabado = await CampaignSetting.findOne({
    where: { key: "sabado" }
  });

  const domingo = await CampaignSetting.findOne({
    where: { key: "domingo" }
  });

  if (sabado?.value === "false" && sab) {
    messageQueue.pause();
    return true;
  }

  if (domingo?.value === "false" && dom) {
    messageQueue.pause();
    return true;
  }

  messageQueue.resume();
  return false;
};

const checkTime = async () => {
  const startHour = await CampaignSetting.findOne({
    where: {
      key: "startHour"
    }
  });

  const endHour = await CampaignSetting.findOne({
    where: {
      key: "endHour"
    }
  });

  const hour = startHour.value as unknown as number;
  const endHours = endHour.value as unknown as number;

  const timeNow = moment().format("HH:mm") as unknown as number;

  if (timeNow <= endHours && timeNow >= hour) {
    messageQueue.resume();

    return true;
  }


  logger.info(
    `Envio inicia as ${hour} e termina as ${endHours}, hora atual ${timeNow} não está dentro do horário`
  );
  messageQueue.clean(0, "delayed");
  messageQueue.clean(0, "wait");
  messageQueue.clean(0, "active");
  messageQueue.clean(0, "completed");
  messageQueue.clean(0, "failed");
  messageQueue.pause();

  return false;
};

// const checkerLimitToday = async (whatsappId: number) => {
//   try {

//     const setting = await SettingMessage.findOne({
//       where: { whatsappId: whatsappId }
//     });


//     const lastUpdate = moment(setting.dateStart);

//     const now = moment();

//     const passou = now.isAfter(lastUpdate, "day");



//     if (setting.sendToday <= setting.limit) {
//       await setting.update({
//         dateStart: moment().format()
//       });

//       return true;
//     }

//     const zerar = true
//     if(passou) {
//       await setting.update({
//         sendToday: 0,
//         dateStart: moment().format()
//       });

//       setting.reload();
//     }


//     setting.reload();

//     logger.info(`Enviada hoje ${setting.sendToday} limite ${setting.limit}`);
//     // sendMassMessage.clean(0, "delayed");
//     // sendMassMessage.clean(0, "wait");
//     // sendMassMessage.clean(0, "active");
//     // sendMassMessage.clean(0, "completed");
//     // sendMassMessage.clean(0, "failed");
//     // sendMassMessage.pause();
//     return false;
//   } catch (error) {
//     logger.error("conexão não tem configuração de envio.");
//   }
// };

export function randomValue(min, max) {
  return Math.floor(Math.random() * max) + min;
}

// Simulação de presença "digitando..." antes de enviar texto via Baileys.
// Duração proporcional ao tamanho da mensagem (~30 chars/s, cap 4s) + jitter.
// Falhas de presença não devem bloquear o envio — por isso try/catch interno.
async function simulateTyping(wbot: any, chatId: string, text: string): Promise<void> {
  try {
    const len = (text || "").length;
    const typingMs = Math.min(Math.max(len / 30, 1), 4) * 1000 + randomValue(0, 800);
    await wbot.sendPresenceUpdate("composing", chatId);
    await new Promise(resolve => setTimeout(resolve, typingMs));
    await wbot.sendPresenceUpdate("paused", chatId);
  } catch { }
}

async function getCapBackoffSettings(companyId: number, isOfficialApi: boolean = false): Promise<CapBackoffSettings> {
  try {
    const settings = await CampaignSetting.findAll({
      where: { companyId },
      attributes: ["key", "value"]
    });

    // Defaults para Baileys (conservadores - atualizados para prevencao de ban)
    let capHourly = Number(process.env.CAP_HOURLY) || 30;
    let capDaily = Number(process.env.CAP_DAILY) || 150;
    let backoffErrorThreshold = Number(process.env.BACKOFF_ERROR_THRESHOLD) || 3;
    let backoffPauseMinutes = Number(process.env.BACKOFF_PAUSE_MINUTES) || 15;

    // Defaults para API Oficial (muito mais altos - Meta permite milhares por dia)
    let officialCapHourly = Number(process.env.OFFICIAL_API_CAP_HOURLY) || 1000;
    let officialCapDaily = Number(process.env.OFFICIAL_API_CAP_DAILY) || 10000;

    settings.forEach(s => {
      try {
        const v = s.value ? JSON.parse(s.value) : null;
        if (v == null) return;

        // Configurações Baileys
        if (s.key === "capHourly") capHourly = Number(v);
        if (s.key === "capDaily") capDaily = Number(v);
        if (s.key === "backoffErrorThreshold") backoffErrorThreshold = Number(v);
        if (s.key === "backoffPauseMinutes") backoffPauseMinutes = Number(v);

        // Configurações API Oficial
        if (s.key === "officialApiCapHourly") officialCapHourly = Number(v);
        if (s.key === "officialApiCapDaily") officialCapDaily = Number(v);
      } catch { }
    });

    // Retornar caps baseado no tipo de conexão
    if (isOfficialApi) {
      return {
        capHourly: officialCapHourly,
        capDaily: officialCapDaily,
        backoffErrorThreshold,
        backoffPauseMinutes
      };
    }

    return { capHourly, capDaily, backoffErrorThreshold, backoffPauseMinutes };
  } catch (e) {
    // Retorna defaults em caso de erro
    if (isOfficialApi) {
      return {
        capHourly: Number(process.env.OFFICIAL_API_CAP_HOURLY) || 1000,
        capDaily: Number(process.env.OFFICIAL_API_CAP_DAILY) || 10000,
        backoffErrorThreshold: Number(process.env.BACKOFF_ERROR_THRESHOLD) || 3,
        backoffPauseMinutes: Number(process.env.BACKOFF_PAUSE_MINUTES) || 15
      };
    }
    return {
      capHourly: Number(process.env.CAP_HOURLY) || 30,
      capDaily: Number(process.env.CAP_DAILY) || 150,
      backoffErrorThreshold: Number(process.env.BACKOFF_ERROR_THRESHOLD) || 3,
      backoffPauseMinutes: Number(process.env.BACKOFF_PAUSE_MINUTES) || 15
    };
  }
}

async function countDeliveredSince(whatsappId: number, sinceISO: string): Promise<number> {
  const sql = `
    SELECT COUNT(cs.id) AS cnt
    FROM "CampaignShipping" cs
    INNER JOIN "Campaigns" c ON c.id = cs."campaignId"
    WHERE c."whatsappId" = :whatsappId
      AND cs."deliveredAt" IS NOT NULL
      AND cs."jobId" IS NOT NULL
      AND cs."deliveredAt" >= :since
  `;
  const result: any[] = await sequelize.query(sql, {
    type: QueryTypes.SELECT,
    replacements: { whatsappId, since: sinceISO }
  });
  return Number(result[0]?.cnt || 0);
}

async function getCapDeferDelayMs(whatsappId: number, caps: CapBackoffSettings): Promise<number> {
  const now = moment();
  // janela horária
  const hourStart = now.clone().startOf("hour");
  const hourlyCount = await countDeliveredSince(whatsappId, hourStart.toISOString());
  let deferHourMs = 0;
  if (hourlyCount >= caps.capHourly) {
    const nextHour = hourStart.clone().add(1, "hour");
    deferHourMs = nextHour.diff(now, "milliseconds") + randomValue(250, 1250);
  }

  // janela diária
  const dayStart = now.clone().startOf("day");
  const dailyCount = await countDeliveredSince(whatsappId, dayStart.toISOString());
  let deferDayMs = 0;
  if (dailyCount >= caps.capDaily) {
    const nextDay = dayStart.clone().add(1, "day");
    deferDayMs = nextDay.diff(now, "milliseconds") + randomValue(1000, 5000);
  }

  return Math.max(deferHourMs, deferDayMs);
}

function getBackoffDeferDelayMs(whatsappId: number): number {
  const state = backoffMap.get(whatsappId);
  if (!state || !state.pausedUntil) return 0;
  const now = Date.now();
  return state.pausedUntil > now ? (state.pausedUntil - now) + randomValue(250, 1000) : 0;
}

// ==== Intervalos (messageInterval, longerIntervalAfter, greaterInterval) ====
async function getIntervalSettings(companyId: number, isOfficialApi: boolean = false): Promise<IntervalSettings> {
  try {
    const settings = await CampaignSetting.findAll({
      where: { companyId },
      attributes: ["key", "value"]
    });

    // Defaults conservadores para Baileys (lê do .env)
    let messageInterval: number = 60;       // segundos
    let longerIntervalAfter: number = 10;   // mensagens
    let greaterInterval: number = 300;       // segundos

    // Defaults para API Oficial (muito mais rápidos)
    let officialApiMessageInterval: number = 1; // 1 segundo padrão

    settings.forEach(s => {
      try {
        const v = s.value ? JSON.parse(s.value) : null;
        if (s.key === "messageInterval" && v != null) messageInterval = Number(v);
        if (s.key === "longerIntervalAfter" && v != null) longerIntervalAfter = Number(v);
        if (s.key === "greaterInterval" && v != null) greaterInterval = Number(v);
        if (s.key === "officialApiMessageInterval" && v != null) officialApiMessageInterval = Number(v);
      } catch { }
    });

    // API Oficial usa o intervalo configurado e os caps da Meta; sem pausa longa oculta.
    if (isOfficialApi) {
      return {
        messageIntervalMs: Math.max(0, officialApiMessageInterval) * 1000,
        longerIntervalAfter: 0,
        greaterIntervalMs: 0,
      };
    }

    // Baileys usa configurações conservadoras
    return {
      messageIntervalMs: Math.max(0, messageInterval) * 1000,
      longerIntervalAfter: Math.max(0, longerIntervalAfter),
      greaterIntervalMs: Math.max(0, greaterInterval) * 1000,
    };
  } catch {
    if (isOfficialApi) {
      return {
        messageIntervalMs: 1000, // 1 segundo
        longerIntervalAfter: 0,
        greaterIntervalMs: 0
      };
    }
    return {
      messageIntervalMs: (Number(process.env.MESSAGE_INTERVAL_SEC) || 60) * 1000,
      longerIntervalAfter: Number(process.env.LONGER_INTERVAL_AFTER) || 10,
      greaterIntervalMs: (Number(process.env.GREATER_INTERVAL_SEC) || 300) * 1000
    };
  }
}

function getPacingDeferDelayMs(whatsappId: number, s: IntervalSettings, isOfficialApi: boolean = false): number {
  const now = Date.now();
  const st = pacingMap.get(whatsappId) || { sentSinceLonger: 0 } as PacingState;

  // Se está bloqueado por pausa longa
  if (st.blockedUntil && st.blockedUntil > now) {
    return (st.blockedUntil - now) + randomValue(100, 300);
  }

  // Se atingiu o limite de mensagens desde a última pausa longa, agenda uma nova pausa
  if (s.longerIntervalAfter > 0 && (st.sentSinceLonger || 0) >= s.longerIntervalAfter) {
    st.blockedUntil = now + s.greaterIntervalMs;
    st.sentSinceLonger = 0;
    pacingMap.set(whatsappId, st);
    return (st.blockedUntil - now) + randomValue(50, 150);
  }

  // Respeita intervalo mínimo entre mensagens
  if (st.lastSentAt) {
    const elapsed = now - st.lastSentAt;
    // Variacao aleatoria de 0-7 segundos para Baileys (nao-oficial) - evita padrao previsivel
    const randomVariationMs = isOfficialApi ? 0 : randomValue(0, 7000);
    const effectiveIntervalMs = s.messageIntervalMs + randomVariationMs;
    if (elapsed < effectiveIntervalMs) {
      return (effectiveIntervalMs - elapsed) + randomValue(100, 300);
    }
  }

  pacingMap.set(whatsappId, st);
  return 0;
}

function updatePacingOnSuccess(whatsappId: number, s: IntervalSettings) {
  const st = pacingMap.get(whatsappId) || { sentSinceLonger: 0 } as PacingState;
  st.lastSentAt = Date.now();
  st.sentSinceLonger = (st.sentSinceLonger || 0) + 1;
  pacingMap.set(whatsappId, st);
}

function updateBackoffOnError(whatsappId: number, caps: CapBackoffSettings, errMsg: string) {
  const patterns = /(too many|rate|limi|429|ban|block|spam)/i;
  const isRateLike = patterns.test(errMsg || "");
  const now = Date.now();
  const current = backoffMap.get(whatsappId) || { count: 0, lastErrorAt: 0 };
  if (!isRateLike) {
    // não conta como erro de rate-limit/ban
    backoffMap.set(whatsappId, { count: 0, lastErrorAt: now, pausedUntil: current.pausedUntil });
    return;
  }
  const count = (current.count || 0) + 1;
  const pausedUntil = count >= caps.backoffErrorThreshold
    ? now + caps.backoffPauseMinutes * 60 * 1000
    : current.pausedUntil;
  backoffMap.set(whatsappId, { count, lastErrorAt: now, pausedUntil });
}

// ==== Blacklist / Suppression List Helpers ====
async function getSuppressionTagNames(companyId: number): Promise<string[]> {
  try {
    const setting = await CampaignSetting.findOne({
      where: { companyId, key: "suppressionTagNames" }
    });
    if (setting?.value) {
      const parsed = JSON.parse(setting.value);
      if (Array.isArray(parsed)) {
        return parsed.map((s: any) => String(s));
      }
    }
  } catch (e) {
    // ignore parse errors, fallback to defaults
  }
  // Padrões comuns de DNC/Opt-out (case-insensitive)
  return [
    "DNC",
    "OPT-OUT",
    "OPTOUT",
    "STOP",
    "SAIR",
    "CANCELAR",
    "REMOVER",
    "DESCADASTRAR"
  ];
}

async function isNumberSuppressed(number: string, companyId: number): Promise<boolean> {
  try {
    const contact = await Contact.findOne({
      where: { number, companyId },
      include: [{ model: Tag, through: { attributes: [] } }]
    });
    if (!contact) return false;
    // Apenas regras de TAG de supressão (DNC/OPT-OUT/STOP/SAIR/etc.)
    const suppressionNames = (await getSuppressionTagNames(companyId)).map(s => s.toLowerCase());
    const names = (contact as any).tags?.map((t: any) => (t?.name || "").toLowerCase()) || [];
    return names.some(n => suppressionNames.includes(n));
  } catch (e) {
    return false;
  }
}

function resetBackoffOnSuccess(whatsappId: number) {
  const current = backoffMap.get(whatsappId);
  if (current) {
    backoffMap.set(whatsappId, { count: 0, lastErrorAt: Date.now(), pausedUntil: current.pausedUntil });
  }
}

// =============================================================================
// Recorrência de campanhas (referência Fluxoo): none | daily | weekly | monthly
// Ao final de um ciclo completo, a campanha recorrente volta a PROGRAMADA com
// scheduledAt no próximo slot — o cron handleVerifyCampaigns faz o resto.
// =============================================================================

// Avança `base` em um ciclo de recorrência preservando o horário do dia.
// Se o slot calculado já passou (ex.: campanha disparou com dias de atraso),
// continua avançando até o próximo slot futuro. Retorna null se a
// recorrência for inválida/"none".
function getNextRecurrenceSlot(
  recurrence: string,
  base: Date | string | null
): Date | null {
  const unitMap: Record<string, moment.unitOfTime.DurationConstructor> = {
    daily: "day",
    weekly: "week",
    monthly: "month"
  };
  const unit = unitMap[recurrence];
  if (!unit) return null;

  const baseMoment = moment(base);
  const next = (baseMoment.isValid() ? baseMoment : moment()).clone();
  // Guard de segurança contra loop infinito em dados corrompidos
  let guard = 0;
  do {
    next.add(1, unit);
    guard += 1;
  } while (!next.isAfter(moment()) && guard < 5000);
  return next.toDate();
}

// Decide o desfecho de um ciclo de disparo:
// - recorrente dentro do limite → volta a PROGRAMADA no próximo slot
// - caso contrário → FINALIZADA
// A mudança de status é condicionada a status='EM_ANDAMENTO' (claim atômico)
// para não sobrescrever cancelamento manual feito durante o disparo e para
// tolerar chamadas concorrentes de verifyAndFinalizeCampaign.
async function finalizeCampaignRun(campaign: any): Promise<void> {
  const campaignId = Number(campaign?.id);
  if (!campaignId) return;

  // Recarrega campos mínimos: `campaign` pode ser o objeto serializado do
  // job (campaignData), que pode estar desatualizado em relação ao banco.
  const fresh = await Campaign.findByPk(campaignId, {
    attributes: ["id", "status", "scheduledAt", "recurrence", "recurrenceEndAt", "companyId", "campaignTagId", "kanbanLaneId"]
  });
  if (!fresh || fresh.status !== "EM_ANDAMENTO") {
    // Já cancelada/finalizada/reagendada por outro caminho — não mexe
    if (fresh) campaign.status = fresh.status;
    return;
  }

  const nextSlot = getNextRecurrenceSlot(fresh.recurrence, fresh.scheduledAt);
  // recurrenceEndAt passado/em igualdade ao próximo slot → encerra a série
  const hasNextCycle =
    !!nextSlot &&
    (!fresh.recurrenceEndAt ||
      !moment(nextSlot).isAfter(moment(fresh.recurrenceEndAt)));

  if (hasNextCycle) {
    const [affected] = await Campaign.update(
      { status: "PROGRAMADA", scheduledAt: nextSlot, completedAt: null },
      { where: { id: campaignId, status: "EM_ANDAMENTO" } }
    );
    if (affected === 0) return; // outro fluxo alterou o status primeiro

    // Remove os disparos do ciclo encerrado para que o próximo ciclo reenvie
    // a todos os contatos — o findOrCreate em PrepareContact pularia os
    // registros já entregues e o ciclo novo finalizaria sem enviar nada.
    // Obs.: o relatório detalhado passa a refletir apenas o último ciclo.
    await CampaignShipping.destroy({ where: { campaignId } });

    invalidateCampaignCache(campaignId);
    campaign.status = "PROGRAMADA";
    campaign.scheduledAt = nextSlot;
    campaign.completedAt = null;
    logger.info(
      `[verifyAndFinalizeCampaign] Campanha recorrente ${campaignId} reagendada (${fresh.recurrence}) para ${moment(nextSlot).format("YYYY-MM-DD HH:mm")}`
    );
    return;
  }

  const [affected] = await Campaign.update(
    { status: "FINALIZADA", completedAt: moment().toDate() },
    { where: { id: campaignId, status: "EM_ANDAMENTO" } }
  );
  if (affected === 0) return;
  invalidateCampaignCache(campaignId);
  campaign.status = "FINALIZADA";
  campaign.completedAt = new Date();

  // Tag de controle da campanha: limpa em massa a marcação residual de todos
  // os contatos disparados (a resposta já remove individualmente no listener)
  await clearCampaignMarkerTags(campaignId, fresh.companyId, fresh.campaignTagId);
}

async function verifyAndFinalizeCampaign(campaign) {
  const companyId = campaign.companyId;
  const campaignId = campaign.id;

  // Suporta múltiplas listas (contactListIds) com fallback para contactListId (para fallback de contagem)
  let listIds: number[] = [];
  if (campaign.contactListIds) {
    try {
      const parsed = typeof campaign.contactListIds === "string"
        ? JSON.parse(campaign.contactListIds)
        : campaign.contactListIds;
      if (Array.isArray(parsed) && parsed.length > 0) {
        listIds = parsed.map((v: any) => Number(v)).filter((v: number) => !isNaN(v));
      }
    } catch { }
  }
  // Fallback para lista única
  if (listIds.length === 0 && campaign.contactListId) {
    listIds = [campaign.contactListId];
  }

  // Finalizar quando TODOS os registros estiverem em estado terminal.
  const terminalCount = await CampaignShipping.count({
    where: {
      campaignId,
      [Op.or]: [
        { deliveredAt: { [Op.ne]: null } },
        { status: { [Op.in]: ["delivered", "failed", "suppressed"] } }
      ]
    }
  });

  // CORREÇÃO: Usar contagem de CampaignShipping (contatos após filtros de tags)
  // ao invés de ContactListItem (total bruto da lista)
  const totalToSend = await CampaignShipping.count({
    where: { campaignId }
  });

  logger.info(`[verifyAndFinalizeCampaign] Campanha=${campaignId} | Total a enviar: ${totalToSend} | Terminal: ${terminalCount}`);

  if (totalToSend > 0 && totalToSend === terminalCount) {
    logger.info(`[verifyAndFinalizeCampaign] Finalizando campanha ${campaignId} - todos ${totalToSend} contatos processados`);
    // Centraliza o desfecho: reagenda se for recorrente, senão FINALIZADA
    await finalizeCampaignRun(campaign);
  } else if (totalToSend === 0) {
    // Fallback: se não há registros em CampaignShipping, verifica se a lista tem contatos
    const listTotal = listIds.length > 0 ? await ContactListItem.count({ where: { contactListId: listIds, companyId } }) : 0;
    logger.warn(`[verifyAndFinalizeCampaign] Campanha ${campaignId} - nenhum registro em CampaignShipping. Lista tem ${listTotal} contatos (possivelmente todos filtrados por tags).`);
    // Se a lista tem contatos mas nenhum foi pra CampaignShipping = todos filtrados
    if (listTotal > 0) {
      logger.info(`[verifyAndFinalizeCampaign] Finalizando campanha ${campaignId} - todos ${listTotal} contatos foram filtrados por tags`);
      await finalizeCampaignRun(campaign);
    }
  }

  // Throttled: evita 1 broadcast completo por mensagem despachada
  emitCampaignUpdateThrottled(companyId, campaign);
}

async function handleProcessCampaign(job) {
  try {
    const { id }: ProcessCampaignData = job.data;
    const campaign = await getCampaign(id);
    if (!campaign) {
      logger.error(`[ProcessCampaign] Campanha ${id} não encontrada, ignorando job.`);
      return;
    }
    const settings = await getSettings(campaign);
    if (campaign) {
      // Suporta múltiplas listas (contactListIds) com fallback para contactListId
      let listIds: number[] = [];
      if (campaign.contactListIds) {
        try {
          const parsed = typeof campaign.contactListIds === "string"
            ? JSON.parse(campaign.contactListIds)
            : campaign.contactListIds;
          if (Array.isArray(parsed) && parsed.length > 0) {
            listIds = parsed.map((v: any) => Number(v)).filter((v: number) => !isNaN(v));
          }
        } catch { }
      }
      // Fallback para lista única
      if (listIds.length === 0 && campaign.contactListId) {
        listIds = [campaign.contactListId];
      }

      if (listIds.length === 0) {
        logger.error(`[ProcessCampaign] Campanha ${id} não tem contactList associada`);
        return;
      }

      // IMPORTANTE: Carregar contatos de TODAS as listas e deduplicar por número
      // N2 (cross-tenant): itens injetados por outro tenant são ignorados
      const allContactsRaw = await ContactListItem.findAll({
        where: { contactListId: listIds, companyId: campaign.companyId },
        attributes: ["id", "name", "number", "canonicalNumber", "email", "isWhatsappValid", "isGroup"]
      });

      // Deduplicação por número de telefone (evita envio duplo se contato estiver em +1 lista)
      const seenNumbers = new Set<string>();
      const dedupedContacts = allContactsRaw.filter(c => {
        const num = (c as any).number;
        if (!num || seenNumbers.has(num)) return false;
        seenNumbers.add(num);
        return true;
      });
      const contacts = await applyCampaignTagFilters(dedupedContacts, campaign);

      logger.info(`[ProcessCampaign] Campanha ${id} | Listas: ${listIds.join(",")} | Total bruto: ${allContactsRaw.length} | Após dedup: ${dedupedContacts.length} | Após filtros: ${contacts.length}`);

      if (!isArray(contacts) || contacts.length === 0) {
        logger.warn(`[ProcessCampaign] Campanha ${id} não tem contatos na lista. Verifique se a lista tem contatos válidos.`);
        // Lista vazia/todos filtrados: encerra o ciclo para não ficar
        // EM_ANDAMENTO eterno — campanha recorrente é reagendada aqui também
        await finalizeCampaignRun(campaign);
        emitCampaignUpdateThrottled(campaign.companyId, campaign);
        return;
      }

      // OTIMIZAÇÃO: Serializar dados da campanha UMA VEZ para passar via job
      // Isso elimina centenas de chamadas getCampaign() durante o processamento
      const campaignData = serializeCampaign(campaign);

      // Processar contatos da lista
      const contactData = contacts.map(contact => ({
        contactId: contact.id,
        campaignId: campaign.id,
        variables: settings.variables,
        isGroup: contact.isGroup
      }));

      // Cadência anti-ban (messageInterval/greaterInterval) só se aplica a
      // canais não-oficiais (Baileys). Campanha 100% API Oficial usa o
      // pacing próprio (officialApiMessageInterval, default 1s) — as travas
      // de cap/backoff por conexão continuam valendo no dispatch.
      const officialOnly = await isCampaignOfficialOnly(campaign);
      const officialIntervals = officialOnly
        ? await getIntervalSettings(campaign.companyId, true)
        : null;
      const officialStaggerMs = Math.max(0, officialIntervals?.messageIntervalMs ?? 1000);

      // const baseDelay = job.data.delay || 0;
      // longerIntervalAfter representa após quantas mensagens aplicar o intervalo maior (contagem)
      const longerIntervalAfter = settings.longerIntervalAfter;
      // intervals em milissegundos
      const greaterIntervalMs = parseToMilliseconds(settings.greaterInterval);
      const messageIntervalMs = parseToMilliseconds(settings.messageInterval);
      // mesmos intervals em segundos para incrementar a data base
      const greaterIntervalSec = settings.greaterInterval;
      const messageIntervalSec = settings.messageInterval;

      // Envio imediato pode ter scheduledAt nulo/stale — a base do pacing
      // precisa ser uma data válida senão todos os delays viram NaN
      let baseDelay = campaign.scheduledAt ? new Date(campaign.scheduledAt) : new Date();
      if (isNaN(baseDelay.getTime())) {
        baseDelay = new Date();
      }

      // Para oficial, respeita scheduledAt sem acumular a cadência anti-ban
      const officialBaseDiffMs = Math.max(0, differenceInSeconds(baseDelay, new Date())) * 1000;

      // const isOpen = await checkTime();
      // const isFds = await checkerWeek();

      const queuePromises = [];
      for (let i = 0; i < contactData.length; i++) {
        let delay: number;
        if (officialOnly) {
          delay = officialBaseDiffMs + (i + 1) * officialStaggerMs;
        } else {
          baseDelay = addSeconds(baseDelay as any, (i > longerIntervalAfter ? greaterIntervalSec : messageIntervalSec) as any);
          delay = calculateDelay(i, baseDelay, longerIntervalAfter, greaterIntervalMs, messageIntervalMs);
        }

        const { contactId, campaignId, variables } = contactData[i];
        // if (isOpen || !isFds) {
        const queuePromise = campaignQueue.add(
          "PrepareContact",
          { contactId, campaignId, variables, delay, campaignData }, // Passa campaignData serializado
          { removeOnComplete: true }
        );
        queuePromises.push(queuePromise);
        logger.info(`Registro enviado pra fila de disparo: Campanha=${campaign.id};Contato=${contacts[i].name};delay=${delay}`);
      }
      await Promise.all(queuePromises);
    }
  } catch (err: any) {
    Sentry.captureException(err);
  }
}

function calculateDelay(
  index: number,
  baseDelay: Date,
  longerIntervalAfterCount: number,
  greaterIntervalMs: number,
  messageIntervalMs: number
) {
  const diffMs = differenceInSeconds(baseDelay, new Date()) * 1000;
  const baseInterval = (index + 1) > longerIntervalAfterCount ? greaterIntervalMs : messageIntervalMs;
  // jitter anti-spam: 0-2000ms
  const jitterMs = randomValue(0, 2000);
  return diffMs + baseInterval + jitterMs;
}

// Verifica se TODAS as conexões usadas pela campanha são API Oficial.
// Campanha mista (oficial + baileys) mantém a cadência anti-ban.
async function isCampaignOfficialOnly(campaign: any): Promise<boolean> {
  try {
    let ids: number[] = [];
    if (campaign.whatsappId) ids.push(Number(campaign.whatsappId));

    if (campaign.dispatchStrategy === "round_robin") {
      let allowed: number[] = [];
      try {
        const parsed = typeof campaign.allowedWhatsappIds === "string"
          ? JSON.parse(campaign.allowedWhatsappIds)
          : campaign.allowedWhatsappIds;
        if (Array.isArray(parsed)) {
          allowed = parsed.map((v: any) => Number(v)).filter((n: number) => !Number.isNaN(n));
        }
      } catch { }

      if (allowed.length > 0) {
        ids = allowed;
      } else {
        // Round-robin sem lista explícita usa TODAS as conexões ativas da empresa
        const all = await Whatsapp.findAll({
          where: { companyId: campaign.companyId, status: "CONNECTED" },
          attributes: ["id", "channelType"]
        });
        return all.length > 0 && all.every(w => w.channelType === "official");
      }
    }

    if (ids.length === 0) return false;

    const whatsapps = await Whatsapp.findAll({
      where: { id: ids, companyId: campaign.companyId },
      attributes: ["id", "channelType"]
    });

    return whatsapps.length > 0 && whatsapps.every(w => w.channelType === "official");
  } catch {
    return false;
  }
}

const rrIndexByCampaign: Map<number, number> = new Map();

async function pickNextWhatsapp(campaign: any): Promise<number> {
  try {
    let allowed: number[] | null = null;
    if (campaign?.allowedWhatsappIds) {
      if (typeof campaign.allowedWhatsappIds === "string") {
        try {
          const parsed = JSON.parse(campaign.allowedWhatsappIds);
          if (Array.isArray(parsed)) allowed = parsed.map((v) => Number(v)).filter((v) => !Number.isNaN(v));
        } catch { }
      } else if (Array.isArray(campaign.allowedWhatsappIds)) {
        allowed = campaign.allowedWhatsappIds.map((v: any) => Number(v)).filter((v: number) => !Number.isNaN(v));
      }
    }
    let candidates: any[] = [];
    if (allowed && allowed.length > 0) {
      candidates = await Whatsapp.findAll({ where: { id: allowed, companyId: campaign.companyId, status: "CONNECTED" } });
    } else {
      candidates = await Whatsapp.findAll({ where: { companyId: campaign.companyId, status: "CONNECTED" } });
    }
    if (!candidates || candidates.length === 0) {
      return campaign.whatsappId; // fallback
    }
    const key = Number(campaign.id);
    const idx = rrIndexByCampaign.get(key) || 0;
    const chosen = candidates[idx % candidates.length];
    rrIndexByCampaign.set(key, (idx + 1) % candidates.length);
    return chosen.id;
  } catch {
    return campaign.whatsappId;
  }
}

async function handlePrepareContact(job) {
  try {
    const { contactId, campaignId, delay, variables, campaignData }: PrepareContactData =
      job.data;

    // OTIMIZAÇÃO: Usar campaignData do job se disponível (evita consulta ao banco)
    // Fallback para getCampaign se campaignData não estiver presente (jobs antigos)
    let campaign: any = campaignData;
    if (!campaign) {
      campaign = await getCampaign(campaignId);
    }

    // Verificação de segurança: campanha deve existir
    if (!campaign) {
      logger.error(`[PrepareContact] Campanha ${campaignId} não encontrada, ignorando job.`);
      return;
    }

    const contact = await getContact(contactId);

    // Verificação de segurança: contato deve existir
    if (!contact) {
      logger.error(`[PrepareContact] Contato ${contactId} não encontrado, ignorando job.`);
      return;
    }

    // Isolamento multi-tenant: contato do job precisa pertencer à empresa da campanha
    if (contact.companyId !== campaign.companyId) {
      logger.error(`[PrepareContact] Contato ${contactId} (empresa ${contact.companyId}) não pertence à empresa da campanha ${campaignId} (${campaign.companyId}). Job descartado.`);
      return;
    }

    const campaignShipping: any = {};
    campaignShipping.number = contact.number;
    campaignShipping.contactId = contactId;
    campaignShipping.campaignId = campaignId;
    const messages = getCampaignValidMessages(campaign) || [];

    if (messages.length > 0) {
      const radomIndex = randomValue(0, messages.length);

      // Enriquecer dados do contato com informações do CRM (Contact)
      let enrichedContact: any = contact;
      try {
        const crmContact = await Contact.findOne({ where: { number: campaignShipping.number, companyId: campaign.companyId } });
        if (crmContact) {
          enrichedContact = { ...contact, ...(crmContact as any).dataValues };
        }
      } catch { }

      const message = getProcessedMessage(
        messages[radomIndex] || "",
        variables,
        enrichedContact
      );

      campaignShipping.message = message === null ? "" : `\u200c${message}`;
      // Salva o índice da mensagem (1..5) para uso de mídia por mensagem
      campaignShipping.messageIndex = (radomIndex || 0) + 1;
    }
    if (campaign.confirmation) {
      const confirmationMessages =
        getCampaignValidConfirmationMessages(campaign) || [];
      if (confirmationMessages.length) {
        const radomIndex = randomValue(0, confirmationMessages.length);
        let enrichedContact: any = contact;
        try {
          const crmContact = await Contact.findOne({ where: { number: campaignShipping.number, companyId: campaign.companyId } });
          if (crmContact) {
            enrichedContact = { ...contact, ...(crmContact as any).dataValues };
          }
        } catch { }
        const message = getProcessedMessage(
          confirmationMessages[radomIndex] || "",
          variables,
          enrichedContact
        );
        campaignShipping.confirmationMessage = `\u200c${message}`;
      }
    }
    // Verifica supressão antes de prosseguir
    const suppressed = await isNumberSuppressed(campaignShipping.number, campaign.companyId);

    const [record, created] = await CampaignShipping.findOrCreate({
      where: {
        campaignId: campaignShipping.campaignId,
        contactId: campaignShipping.contactId
      },
      defaults: campaignShipping
    });

    if (!created) {
      // Se já foi entregue ou tem status final, não reagendar
      if (
        record.deliveredAt !== null ||
        record.status === "delivered" ||
        record.status === "failed" ||
        record.status === "suppressed"
      ) {
        logger.info(
          `[PrepareContact] Registro já finalizado (status=${record.status}, deliveredAt=${record.deliveredAt}). Campanha=${campaign.id}; Registro=${record.id}`
        );
        await verifyAndFinalizeCampaign(campaign);
        return;
      }

      // Atualiza dados se ainda não finalizado
      record.set(campaignShipping);
      await record.save();
    }

    if (suppressed) {
      await record.update({ deliveredAt: moment(), jobId: null });
      logger.warn(`Contato suprimido (opt-out/blacklist). Ignorando envio: Campanha=${campaign.id};Contato=${campaignShipping.number}`);
      await verifyAndFinalizeCampaign(campaign);
      return;
    }

    if (
      record.deliveredAt === null &&
      record.confirmationRequestedAt === null &&
      !["delivered", "failed", "suppressed"].includes(record.status)
    ) {
      // Seleciona a conexão por contato se a estratégia da campanha for round_robin
      let selectedWhatsappId = campaign.whatsappId;
      if (campaign?.dispatchStrategy === "round_robin") {
        selectedWhatsappId = await pickNextWhatsapp(campaign);
      }
      const nextJob = await campaignQueue.add(
        "DispatchCampaign",
        {
          campaignId: campaign.id,
          campaignShippingId: record.id,
          contactListItemId: contactId,
          selectedWhatsappId,
          campaignData // Propaga campaignData para o próximo job
        },
        {
          delay
        }
      );

      await record.update({ jobId: String(nextJob.id) });
    }

    await verifyAndFinalizeCampaign(campaign);
  } catch (err: any) {
    Sentry.captureException(err);
    logger.error(`campaignQueue -> PrepareContact -> error: ${err.message}`);
  }
}

// Erros permanentes da Meta: reenviar só gera novos erros e pode degradar
// a qualidade da WABA (a Meta recomenda não reenviar em <24h para 131026).
const PERMANENT_META_ERROR_CODES = new Set([
  "100",    // Invalid parameter
  "131026", // Message undeliverable (inclui limite de marketing por usuário)
  "131047", // Mensagem fora da janela de 24h / re-engajamento
  "131049", // Não entregue p/ manter engajamento saudável do ecossistema
  "131051", // Mensagem não entregue por restrição de entrega
  "131053"  // Mídia não suportada
]);

const isPermanentMetaError = (err: any): boolean => {
  const code = String(
    err?.originalError?.response?.data?.error?.code ?? err?.code ?? ""
  );
  if (PERMANENT_META_ERROR_CODES.has(code)) return true;
  const n = Number(code);
  // Família 132xxx: erros de parâmetro/componente de template
  return n >= 132000 && n < 133000;
};

async function handleDispatchCampaign(job) {
  try {
    const { data } = job;
    const { campaignShippingId, campaignId, campaignData } = data as DispatchCampaignData;

    // OTIMIZAÇÃO: Usar campaignData do job se disponível (evita consulta ao banco)
    // Mas ainda precisa verificar status atualizado para respeitar pause/cancel
    let campaign: any = campaignData;

    // Verificar status atualizado da campanha (consulta leve, apenas status)
    const campaignStatus = await Campaign.findByPk(campaignId, {
      attributes: ["id", "status", "campaignTagId", "kanbanLaneId"]
    });

    // Se não tem campaignData, buscar campanha completa (compatibilidade com jobs antigos)
    if (!campaign) {
      campaign = await getCampaign(campaignId);
    } else if (campaignStatus) {
      // Atualizar status no campaignData para respeitar pause/cancel
      campaign.status = campaignStatus.status;
      // Reidrata a tag de controle do banco: snapshots serializados antes do
      // campo existir chegam sem campaignTagId e a marcação seria pulada
      campaign.campaignTagId = campaignStatus.campaignTagId;
      // Idem para a lane do kanban (campo adicionado depois dos snapshots)
      campaign.kanbanLaneId = campaignStatus.kanbanLaneId;
    }

    // Se a campanha foi pausada/cancelada/finalizada, não deve continuar tentando enviar.
    if (!campaign || campaign.status !== "EM_ANDAMENTO") {
      try {
        const record = campaignShippingId ? await CampaignShipping.findByPk(campaignShippingId) : null;
        if (record) {
          await record.update({ jobId: null });
        }
      } catch { }

      if (campaign) {
        await verifyAndFinalizeCampaign(campaign);
      }
      return;
    }

    const selectedWhatsappId: number = (data as any)?.selectedWhatsappId || campaign.whatsappId;
    const whatsapp = await Whatsapp.findByPk(selectedWhatsappId);

    if (!whatsapp) {
      logger.error(`campaignQueue -> DispatchCampaign -> error: whatsapp not found`);
      return;
    }

    // Isolamento multi-tenant: a conexão usada no disparo precisa ser da empresa da campanha
    if (whatsapp.companyId !== campaign.companyId) {
      logger.error(`campaignQueue -> DispatchCampaign -> whatsapp ${selectedWhatsappId} pertence à empresa ${whatsapp.companyId}, esperado ${campaign.companyId}. Job descartado.`);
      return;
    }

    const isOfficial = whatsapp.channelType === "official";
    const hasMetaTemplate = Boolean((campaign as any).metaTemplateName);

    // Para conexões não-oficiais (Baileys), seguimos usando wbot normalmente
    let wbot: any = null;
    if (!isOfficial) {
      wbot = await GetWhatsappWbot(whatsapp);

      // Se wbot não existe ou não está autenticado, reagendar o job
      if (!wbot || !wbot?.user?.id) {
        const delayMs = 15000; // 15 segundos para dar tempo de reconectar
        logger.warn(`[DispatchCampaign][Baileys] wbot não disponível ou não autenticado. Reagendando em ${delayMs}ms. Campanha=${campaignId}; Registro=${campaignShippingId}`);
        
        const nextJob = await campaignQueue.add(
          "DispatchCampaign",
          { campaignId, campaignShippingId, contactListItemId: data.contactListItemId, selectedWhatsappId, campaignData },
          { delay: delayMs, removeOnComplete: true }
        );
        
        // Atualizar registro diretamente (campaignShipping ainda não foi carregado)
        await CampaignShipping.update(
          {
            jobId: String(nextJob.id),
            status: 'pending',
            lastError: 'WhatsApp não conectado, reagendando...',
            lastErrorAt: moment().toDate()
          },
          { where: { id: campaignShippingId } }
        );
        return;
      }
      
      logger.debug(`[DispatchCampaign][Baileys] wbot pronto: user=${wbot.user?.id}`);
    }

    logger.info(
      `Disparo de campanha solicitado: Campanha=${campaignId};Registro=${campaignShippingId}`
    );

    const campaignShipping = await CampaignShipping.findByPk(
      campaignShippingId,
      {
        include: [{ model: ContactListItem, as: "contact" }]
      }
    );

    if (!campaignShipping || !campaignShipping.number) {
      logger.error(`campaignQueue -> DispatchCampaign -> error: campaignShipping not found or number missing (id=${campaignShippingId})`);
      return;
    }

    // Isolamento multi-tenant: registro de envio precisa pertencer à campanha do job
    if (campaignShipping.campaignId !== campaignId) {
      logger.error(`campaignQueue -> DispatchCampaign -> registro ${campaignShippingId} pertence à campanha ${campaignShipping.campaignId}, esperado ${campaignId}. Job descartado.`);
      return;
    }

    // BUG-15 fix: Verificar status final antes de processar
    // Entre o agendamento e a execução do job, o registro pode ter sido cancelado/suprimido/já enviado
    const validStatusesForDispatch = ["pending", "scheduled", "processing"];
    if (!validStatusesForDispatch.includes(campaignShipping.status)) {
      logger.warn(`[DispatchCampaign] Registro ${campaignShippingId} com status "${campaignShipping.status}" — ignorando (já processado ou cancelado)`);
      return;
    }

    // Atualiza status para processando
    await campaignShipping.update({ status: 'processing' });

    // Checagem de supressão antes do envio
    const suppressed = await isNumberSuppressed(campaignShipping.number, campaign.companyId);
    if (suppressed) {
      await campaignShipping.update({
        deliveredAt: moment(),
        status: 'suppressed',
        lastError: 'Contato na lista de supressão (DNC/Opt-out)'
      });
      await verifyAndFinalizeCampaign(campaign);
      logger.warn(`Contato suprimido (opt-out/blacklist). Não enviado: Campanha=${campaignId};Contato=${campaignShipping.number}`);
      return;
    }

    // Cap, Backoff e Pacing por conexão (whatsappId)
    // API Oficial: pacing muito mais rápido vs Baileys
    // API Oficial também tem caps muito mais altos (Meta permite milhares por dia)
    const caps = await getCapBackoffSettings(campaign.companyId, isOfficial);
    const intervals = await getIntervalSettings(campaign.companyId, isOfficial);

    const capDelayMs = await getCapDeferDelayMs(selectedWhatsappId, caps);
    const backoffDelayMs = getBackoffDeferDelayMs(selectedWhatsappId);
    const pacingDelayMs = getPacingDeferDelayMs(selectedWhatsappId, intervals, isOfficial);
    const deferMs = Math.max(capDelayMs, backoffDelayMs, pacingDelayMs);
    if (deferMs > 0) {
      const nextJob = await campaignQueue.add(
        "DispatchCampaign",
        { campaignId, campaignShippingId, contactListItemId: data.contactListItemId, selectedWhatsappId, campaignData },
        { delay: deferMs, removeOnComplete: true }
      );
      await campaignShipping.update({ jobId: String(nextJob.id) });
      logger.warn(`Cap/Backoff/Pacing ativo. Reagendando envio: Campanha=${campaignId};Registro=${campaignShippingId}; delay=${deferMs}ms; cap=${capDelayMs}; backoff=${backoffDelayMs}; pacing=${pacingDelayMs}`);
      return;
    }
    logger.info(
      `Sem deferimento: prosseguindo com envio imediato. Campanha=${campaignId};Registro=${campaignShippingId}; capDelayMs=${capDelayMs}; backoffDelayMs=${backoffDelayMs}; pacingDelayMs=${pacingDelayMs}`
    );

    const isGroup = Boolean(campaignShipping.contact && campaignShipping.contact.isGroup);
    const chatId = isGroup
      ? `${campaignShipping.number}@g.us`
      : `${campaignShipping.number}@s.whatsapp.net`;

    // ===== Caminho API Oficial com Template Meta =====
    const useOfficialTemplate = isOfficial && hasMetaTemplate;

    // Se conexão é API Oficial mas campanha não tem template Meta configurado,
    // não podemos usar wbot (Baileys) e nem enviar mensagem livre sem controle.
    // Nesses casos, marcamos o envio como falho com uma mensagem clara.
    if (isOfficial && !useOfficialTemplate) {
      const errorMsg = "Campanha com API Oficial requer template Meta configurado (metaTemplateName).";
      logger.error(
        `[DispatchCampaign] Conexão API Oficial (whatsappId=${selectedWhatsappId}) sem metaTemplateName configurado. Campanha=${campaignId}; Registro=${campaignShippingId}`
      );
      await campaignShipping.update({
        status: 'failed',
        attempts: (campaignShipping.attempts || 0) + 1,
        lastError: errorMsg,
        lastErrorAt: moment().toDate()
      });
      await verifyAndFinalizeCampaign(campaign);
      return;
    }

    if (useOfficialTemplate) {
      const templateName = (campaign as any).metaTemplateName as string;
      const languageCode = ((campaign as any).metaTemplateLanguage as string) || "pt_BR";
      let sentWid: string | undefined;
      let templateCategory: string | null = null;

      try {
        // REGRA UNIFICADA: TODA campanha cria ticket "campaign" primeiro
        // Exceto se já existe ticket "open" - nesse caso, reusar e apenas registrar mensagem
        {
          // Cria/usa contato no CRM
          const { canonical: canonicalNumber } = safeNormalizePhoneNumber(String(campaignShipping.number || ""));
          const normalizedNumber = canonicalNumber || String(campaignShipping.number || "");
          const [contact] = await Contact.findOrCreate({
            where: {
              number: normalizedNumber,
              companyId: campaign.companyId
            },
            defaults: {
              companyId: campaign.companyId,
              name: campaignShipping.contact.name,
              number: normalizedNumber,
              email: campaignShipping.contact.email,
              whatsappId: selectedWhatsappId,
              profilePicUrl: ""
            }
          });

          // Verificar se já existe ticket OPEN para este contato
          const existingOpenTicket = await Ticket.findOne({
            where: {
              contactId: contact.id,
              whatsappId: selectedWhatsappId,
              companyId: campaign.companyId,
              status: "open"
            }
          });

          // Parsear metaTemplateVariables se vier como string
          let variablesConfig = (campaign as any).metaTemplateVariables;
          if (typeof variablesConfig === 'string') {
            try {
              variablesConfig = JSON.parse(variablesConfig);
            } catch (e) {
              logger.warn(`[DispatchCampaign] Erro ao parsear metaTemplateVariables: ${e}`);
              variablesConfig = undefined;
            }
          }
          logger.info(`[DispatchCampaign][Official] metaTemplateVariables: ${JSON.stringify(variablesConfig)}`);

          // Mapear parâmetros do template se houver configuração
          let templateComponents = undefined;
          if (variablesConfig && Object.keys(variablesConfig).length > 0) {
            try {
              const templateDef = await GetTemplateDefinition(
                selectedWhatsappId,
                templateName,
                languageCode
              );
              if (templateDef.parameters.length > 0) {
                templateComponents = MapTemplateParameters(
                  templateDef.parameters,
                  contact,
                  variablesConfig
                );
                logger.info(`[DispatchCampaign] Template mapeado com ${templateDef.parameters.length} parâmetros`);
              }
            } catch (e) {
              logger.warn(`[DispatchCampaign] Erro ao mapear template: ${e}`);
            }
          }

          // NOVO: Se template tem header com mídia, adicionar componente header
          // e guardar info para salvar mídia no histórico
          let templateHeaderMediaType: string | null = null;
          let templateHeaderHandle: string | null = null;
          let templateBodyText: string = "";
          let templateFooterText: string = "";
          let templateButtonsPreview: Array<{ type: string; text: string }> = [];
          try {
            const templateDef = await GetTemplateDefinition(selectedWhatsappId, templateName, languageCode);

            // Extrair texto do body do template
            templateBodyText = templateDef.body || "";
            templateCategory = templateDef.category || null;
            templateFooterText = templateDef.footer || "";
            templateButtonsPreview = templateDef.buttons || [];

            // Substituir variáveis {{1}}, {{2}}, etc. pelos valores reais
            if (templateComponents && Array.isArray(templateComponents)) {
              const bodyComponent = templateComponents.find((c: any) => c.type === "body");
              if (bodyComponent && bodyComponent.parameters) {
                bodyComponent.parameters.forEach((param: any, index: number) => {
                  const placeholder = `{{${index + 1}}}`;
                  const value = param.text || "";
                  templateBodyText = templateBodyText.replace(new RegExp(placeholder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), value);
                });
              }
            }

            if (templateDef.headerFormat &&
              ["DOCUMENT", "IMAGE", "VIDEO"].includes(templateDef.headerFormat)) {
              // header_handle é token opaco do Resumable Upload — não baixável.
              // Resolver a mídia real: arquivo persistido na criação do template
              // (WhatsappTemplate.headerMediaPath) ou URL pública do handle.
              const backendUrl = process.env.BACKEND_URL || "http://localhost:8080";
              let headerMediaUrl: string | null = null;
              let headerMediaLocalPath: string | null = null;

              const localTemplate = await WhatsappTemplate.findOne({
                where: {
                  whatsappId: selectedWhatsappId,
                  companyId: campaign.companyId,
                  name: templateName,
                  language: languageCode
                }
              });
              if (localTemplate?.headerMediaPath) {
                const filePath = path.resolve(
                  "public",
                  `company${campaign.companyId}`,
                  localTemplate.headerMediaPath
                );
                if (fs.existsSync(filePath)) {
                  headerMediaLocalPath = localTemplate.headerMediaPath;
                  headerMediaUrl = `${backendUrl}/public/company${campaign.companyId}/${localTemplate.headerMediaPath}`;
                }
              }

              // Fallback: templates criados no Manager podem trazer URL real no handle
              if (!headerMediaUrl && /^https?:\/\//.test(templateDef.headerHandle || "")) {
                headerMediaUrl = templateDef.headerHandle;
              }

              if (!headerMediaUrl) {
                throw new Error(
                  `Template "${templateName}" exige mídia no cabeçalho, mas nenhum arquivo está disponível. ` +
                  `Recadastre a mídia na edição do template em Templates Meta.`
                );
              }

              logger.info(`[DispatchCampaign] Template tem header ${templateDef.headerFormat}, incluindo no payload`);
              templateHeaderMediaType = templateDef.headerFormat.toLowerCase();
              templateHeaderHandle = headerMediaLocalPath;
              const headerComponent = {
                type: "header",
                parameters: [{
                  type: templateDef.headerFormat.toLowerCase(),
                  [templateDef.headerFormat.toLowerCase()]: {
                    // /public/companyX exige credencial — Meta baixa a URL
                    // sem cookie/JWT, então envia com assinatura temporária
                    link: signPublicMediaUrl(headerMediaUrl, campaign.companyId)
                  }
                }]
              };
              if (templateComponents && Array.isArray(templateComponents)) {
                templateComponents = [headerComponent, ...templateComponents];
              } else {
                templateComponents = [headerComponent];
              }
            }
          } catch (err: any) {
            logger.warn(`[DispatchCampaign] Erro ao processar header do template: ${err.message}`);
          }

          // Determinar usuário baseado nas tags do contato (se múltiplos usuários configurados)
          let targetUserId = campaign.userId || null;
          if ((campaign as any).userIds) {
            try {
              const userIdsArray = typeof (campaign as any).userIds === 'string'
                ? JSON.parse((campaign as any).userIds)
                : (campaign as any).userIds;

              if (Array.isArray(userIdsArray) && userIdsArray.length > 0) {
                const matchedUserId = await getUserIdByContactTags(contact.id, userIdsArray, campaign.companyId);
                if (matchedUserId) {
                  targetUserId = matchedUserId;
                  logger.info(`[DispatchCampaign][Official] Usuário ${targetUserId} selecionado por tag para contato ${contact.id}`);
                } else {
                  targetUserId = null;
                  logger.info(`[DispatchCampaign][Official] Sem match de tag, ticket ficará sem usuário específico`);
                }
              }
            } catch (e) {
              logger.warn(`[DispatchCampaign][Official] Erro ao processar userIds: ${e}`);
            }
          }

          let ticket: Ticket;

          if (existingOpenTicket) {
            // REGRA: Se já existe ticket OPEN, reusar e apenas registrar mensagem
            ticket = existingOpenTicket;
            logger.info(`[DispatchCampaign][Official] Reusando ticket OPEN #${ticket.id} para contato ${contact.id}`);
          } else {
            // REGRA: Criar ticket com status "campaign" primeiro
            ticket = await FindOrCreateTicketService(
              contact,
              whatsapp,
              0, // unreadMessages
              campaign.companyId,
              campaign.queueId,
              null, // userId - sem usuário atribuído inicialmente
              null, // groupContact
              "whatsapp", // channel
              false, // isImported
              false, // isForward
              null, // settings
              false, // isTransfered
              true // isCampaign
            );

            // Forçar status "campaign" mas PRESERVAR userId para carteiras
            await ticket.update({
              status: "campaign",
              userId: targetUserId, // IMPORTANTE: preservar carteira do usuário
              queueId: campaign.queueId || ticket.queueId
            });
            ticket = await ShowTicketService(ticket.id, campaign.companyId);
            logger.info(`[DispatchCampaign][Official] Ticket #${ticket.id} criado com status "campaign", fila=${campaign.queueId}, userId=${targetUserId} (carteira)`);
          }

          // Tag de controle da campanha: marca o contato como "em campanha"
          // (removida quando ele responde ou quando a campanha finaliza)
          if (campaign.campaignTagId && contact?.id) {
            try {
              const [, created] = await ContactTag.findOrCreate({
                where: {
                  contactId: contact.id,
                  tagId: campaign.campaignTagId,
                  companyId: campaign.companyId
                }
              });
              if (created) {
                logger.info(`[DispatchCampaign][Official] Tag de controle ${campaign.campaignTagId} aplicada ao contato ${contact.id}`);
              }
            } catch (e) {
              logger.warn(`[DispatchCampaign][Official] Falha ao aplicar tag ${campaign.campaignTagId} no contato ${contact.id}: ${e}`);
            }
          }

          // Lane do Kanban: posiciona o lead na fase configurada assim que o
          // ticket da campanha é criado (mesma semântica do drag-drop —
          // limpa as lanes anteriores do ticket e aplica a nova).
          if (campaign.kanbanLaneId && ticket?.id) {
            try {
              const currentTags = await TicketTag.findAll({
                where: { ticketId: ticket.id, companyId: campaign.companyId }
              });
              const kanbanTags = await Tag.findAll({
                where: { id: { [Op.in]: currentTags.map(t => t.tagId) }, kanban: 1, companyId: campaign.companyId }
              });
              const kanbanTagIds = kanbanTags.map(t => t.id);
              if (kanbanTagIds.length > 0) {
                await TicketTag.destroy({ where: { ticketId: ticket.id, companyId: campaign.companyId, tagId: { [Op.in]: kanbanTagIds } } });
              }
              await TicketTag.findOrCreate({
                where: {
                  ticketId: ticket.id,
                  tagId: campaign.kanbanLaneId,
                  companyId: campaign.companyId
                }
              });
              logger.info(`[DispatchCampaign][Official] Lane ${campaign.kanbanLaneId} aplicada ao ticket ${ticket.id}`);
            } catch (e) {
              logger.warn(`[DispatchCampaign][Official] Falha ao aplicar lane ${campaign.kanbanLaneId} no ticket ${ticket.id}: ${e}`);
            }
          }

          // Enviar template
          const adapter = await GetWhatsAppAdapter(whatsapp);
          if (typeof adapter.sendTemplate === "function") {
            const sentMessage = await adapter.sendTemplate(
              campaignShipping.number,
              templateName,
              languageCode,
              templateComponents
            );

            // Salvar mensagem no banco para aparecer no histórico do ticket
            const messageId = sentMessage?.id || `campaign-${Date.now()}`;
            sentWid = sentMessage?.id;
            await CreateMessageService({
              messageData: {
                wid: messageId,
                ticketId: ticket.id,
                contactId: contact.id,
                body: templateBodyText || campaignShipping.message || `Template: ${templateName}`,
                fromMe: true,
                // Se o template tinha header de mídia, salvar mediaUrl/mediaType para exibir no ticket
                mediaType: templateHeaderMediaType || "extendedTextMessage",
                mediaUrl: templateHeaderHandle || undefined,
                read: true,
                ack: 1,
                remoteJid: contact.remoteJid,
                dataJson: buildOfficialPreviewData({
                  body: templateBodyText || campaignShipping.message || `Template: ${templateName}`,
                  footer: templateFooterText,
                  buttons: templateButtonsPreview.map((button, index) => ({
                    id: `tpl-btn-${index + 1}`,
                    text: button.text,
                    type: button.type
                  })),
                  meta: {
                    kind: "campaign-template",
                    templateName,
                    languageCode
                  }
                }) || null,
                isCampaign: true // Não emite para a sala (evita notificação)
              },
              companyId: campaign.companyId
            });
            logger.info(`[DispatchCampaign][Official] Template ${templateName} enviado para ticket #${ticket.id}`);
          } else {
            logger.error("[DispatchCampaign][Official] Adapter oficial não suporta sendTemplate");
            throw new Error("Adapter oficial não suporta sendTemplate");
          }
        }

        // Custo estimado do envio em R$ conforme categoria do template
        // (tarifa vigente em WabaPricingRates — pricing_analytics ou manual)
        let estimatedCost: number | null = null;
        if (templateCategory) {
          try {
            estimatedCost = await getSendCostBrl({
              companyId: campaign.companyId,
              whatsappId: selectedWhatsappId,
              category: templateCategory
            });
          } catch (costErr: any) {
            logger.warn(`[DispatchCampaign] Falha ao calcular custo estimado: ${costErr.message}`);
          }
        }

        await campaignShipping.update({
          deliveredAt: moment(),
          status: 'delivered',
          wid: sentWid || null,
          metaStatus: sentWid ? 'sent' : null,
          estimatedCost,
          attempts: (campaignShipping.attempts || 0) + 1
        });
        resetBackoffOnSuccess(selectedWhatsappId);
        updatePacingOnSuccess(selectedWhatsappId, intervals);

      } catch (err: any) {
        logger.error(`[DispatchCampaign][OfficialTemplate] Erro ao enviar template: ${err.message}`);
        throw err;
      }
    } else {
      // REGRA UNIFICADA BAILEYS: TODA campanha cria ticket "campaign" primeiro
      // Exceto se já existe ticket "open" - nesse caso, reusar e apenas registrar mensagem
      let lastSentWid: string | undefined;
      const { canonical: canonicalNumber } = safeNormalizePhoneNumber(String(campaignShipping.number || ""));
      const normalizedNumber = canonicalNumber || String(campaignShipping.number || "");
      const [contact] = await Contact.findOrCreate({
        where: {
          number: normalizedNumber,
          companyId: campaign.companyId
        },
        defaults: {
          companyId: campaign.companyId,
          name: campaignShipping.contact.name,
          number: normalizedNumber,
          email: campaignShipping.contact.email,
          whatsappId: selectedWhatsappId,
          profilePicUrl: ""
        }
      });

      // Verificar se já existe ticket OPEN para este contato
      const existingOpenTicket = await Ticket.findOne({
        where: {
          contactId: contact.id,
          whatsappId: selectedWhatsappId,
          companyId: campaign.companyId,
          status: "open"
        }
      });

      // Determinar usuário baseado nas tags do contato (se múltiplos usuários configurados)
      let targetUserId = campaign.userId || null;
      if ((campaign as any).userIds) {
        try {
          const userIdsArray = typeof (campaign as any).userIds === 'string'
            ? JSON.parse((campaign as any).userIds)
            : (campaign as any).userIds;

          if (Array.isArray(userIdsArray) && userIdsArray.length > 0) {
            const matchedUserId = await getUserIdByContactTags(contact.id, userIdsArray, campaign.companyId);
            if (matchedUserId) {
              targetUserId = matchedUserId;
              logger.info(`[DispatchCampaign][Baileys] Usuário ${targetUserId} selecionado por tag para contato ${contact.id}`);
            } else {
              targetUserId = null;
              logger.info(`[DispatchCampaign][Baileys] Sem match de tag, ticket ficará sem usuário específico`);
            }
          }
        } catch (e) {
          logger.warn(`[DispatchCampaign][Baileys] Erro ao processar userIds: ${e}`);
        }
      }

      let ticket: Ticket;

      if (existingOpenTicket) {
        // REGRA: Se já existe ticket OPEN, reusar e apenas registrar mensagem
        ticket = existingOpenTicket;
        logger.info(`[DispatchCampaign][Baileys] Reusando ticket OPEN #${ticket.id} para contato ${contact.id}`);
      } else {
        // REGRA: Criar ticket com status "campaign" primeiro
        ticket = await FindOrCreateTicketService(
          contact,
          whatsapp,
          0, // unreadMessages
          campaign.companyId,
          campaign.queueId,
          null, // userId - sem usuário atribuído inicialmente
          null, // groupContact
          "whatsapp", // channel
          false, // isImported
          false, // isForward
          null, // settings
          false, // isTransfered
          true // isCampaign
        );

        // Forçar status "campaign" mas PRESERVAR userId para carteiras
        await ticket.update({
          status: "campaign",
          userId: targetUserId, // IMPORTANTE: preservar carteira do usuário
          queueId: campaign.queueId || ticket.queueId
        });
        ticket = await ShowTicketService(ticket.id, campaign.companyId);
        logger.info(`[DispatchCampaign][Baileys] Ticket #${ticket.id} criado com status "campaign", fila=${campaign.queueId}, userId=${targetUserId} (carteira)`);
      }

      // Tag de controle da campanha: marca o contato como "em campanha"
      // (removida quando ele responde ou quando a campanha finaliza)
      if (campaign.campaignTagId && contact?.id) {
        try {
          const [, created] = await ContactTag.findOrCreate({
            where: {
              contactId: contact.id,
              tagId: campaign.campaignTagId,
              companyId: campaign.companyId
            }
          });
          if (created) {
            logger.info(`[DispatchCampaign][Baileys] Tag de controle ${campaign.campaignTagId} aplicada ao contato ${contact.id}`);
          }
        } catch (e) {
          logger.warn(`[DispatchCampaign][Baileys] Falha ao aplicar tag ${campaign.campaignTagId} no contato ${contact.id}: ${e}`);
        }
      }

      // Lane do Kanban: posiciona o lead na fase configurada assim que o
      // ticket da campanha é criado (mesma semântica do drag-drop).
      if (campaign.kanbanLaneId && ticket?.id) {
        try {
          const currentTags = await TicketTag.findAll({
            where: { ticketId: ticket.id, companyId: campaign.companyId }
          });
          const kanbanTags = await Tag.findAll({
            where: { id: { [Op.in]: currentTags.map(t => t.tagId) }, kanban: 1, companyId: campaign.companyId }
          });
          const kanbanTagIds = kanbanTags.map(t => t.id);
          if (kanbanTagIds.length > 0) {
            await TicketTag.destroy({ where: { ticketId: ticket.id, companyId: campaign.companyId, tagId: { [Op.in]: kanbanTagIds } } });
          }
          await TicketTag.findOrCreate({
            where: {
              ticketId: ticket.id,
              tagId: campaign.kanbanLaneId,
              companyId: campaign.companyId
            }
          });
          logger.info(`[DispatchCampaign][Baileys] Lane ${campaign.kanbanLaneId} aplicada ao ticket ${ticket.id}`);
        } catch (e) {
          logger.warn(`[DispatchCampaign][Baileys] Falha ao aplicar lane ${campaign.kanbanLaneId} no ticket ${ticket.id}: ${e}`);
        }
      }

      // NOTA: Verificação de wbot.user já foi feita no início da função (linhas 1732-1754)
      // Se chegou aqui, o wbot está pronto para enviar

      if (whatsapp.status === "CONNECTED") {
        if (campaign.confirmation && campaignShipping.confirmation === null) {
          await simulateTyping(wbot, chatId, campaignShipping.confirmationMessage);
          const confirmationMessage = await wbot.sendMessage(chatId, {
            text: `\u200c${campaignShipping.confirmationMessage}`
          });

          await verifyMessage(confirmationMessage, ticket, contact, null, true, false, true); // isCampaign=true

          await campaignShipping.update({ confirmationRequestedAt: moment() });
        } else {

          // Seleciona mídia por mensagem (prioridade) ou global (fallback)
          const msgIdx: number | undefined = (campaignShipping as any).messageIndex;
          const perUrl: string | null = msgIdx ? (campaign as any)[`mediaUrl${msgIdx}`] : null;
          const perName: string | null = msgIdx ? (campaign as any)[`mediaName${msgIdx}`] : null;

          // LOG DE DIAGNÓSTICO - Mídia por mensagem
          logger.info(`[DispatchCampaign][MEDIA-DEBUG] Campanha=${campaign.id} | msgIdx=${msgIdx} | perUrl=${perUrl} | perName=${perName} | mediaPath(global)=${campaign.mediaPath} | mediaName(global)=${campaign.mediaName}`);

          const publicFolder = path.resolve(__dirname, "..", "public");
          const urlToLocalPath = (url: string | null | undefined): string | null => {
            try {
              if (!url) return null;
              let p = url as string;
              if (/^https?:\/\//i.test(p)) {
                const u = new URL(p);
                p = u.pathname;
              }
              const marker = "/public/";
              const idx = p.indexOf(marker);
              if (idx >= 0) {
                const rel = p.substring(idx + marker.length);
                return path.join(publicFolder, rel);
              }
              // casos: "/companyX/arquivo" ou "companyX/arquivo"
              p = p.replace(/^\/+/, "");
              return path.join(publicFolder, p);
            } catch {
              return null;
            }
          };

          const perMessageFilePath = urlToLocalPath(perUrl);
          const hasPerMessageMedia = Boolean(perMessageFilePath && perName);

          // LOG DE DIAGNÓSTICO - Caminho do arquivo
          logger.info(`[DispatchCampaign][MEDIA-DEBUG] perMessageFilePath=${perMessageFilePath} | hasPerMessageMedia=${hasPerMessageMedia} | fileExists=${perMessageFilePath ? fs.existsSync(perMessageFilePath) : 'N/A'}`);

          if (!hasPerMessageMedia && !campaign.mediaPath) {
            await simulateTyping(wbot, chatId, campaignShipping.message);
            const sentMessage = await wbot.sendMessage(chatId, {
              text: `\u200c${campaignShipping.message}`
            });
            lastSentWid = sentMessage?.key?.id || lastSentWid;
            await verifyMessage(sentMessage, ticket, contact, null, true, false, true); // isCampaign=true
          }

          if (hasPerMessageMedia || campaign.mediaPath) {
            const filePath = hasPerMessageMedia
              ? (perMessageFilePath as string)
              : path.join(publicFolder, `company${campaign.companyId}`, campaign.mediaPath);

            const fileName = hasPerMessageMedia ? (perName as string) : campaign.mediaName;
            
            // Detectar se é áudio ANTES de processar (getMessageOptions converte para ogg)
            const mimeType = require("mime-types").lookup(filePath);
            const isAudio = mimeType && mimeType.startsWith("audio/");
            
            // Verificar se deve enviar mídia separada do texto
            const sendSeparately = (campaign as any).sendMediaSeparately === true;
            const hasText = campaignShipping.message && campaignShipping.message.trim();
            
            // Se sendMediaSeparately OU áudio → enviar texto primeiro (2 mensagens)
            // Senão → enviar mídia com caption (1 mensagem)
            const captionText = (sendSeparately || isAudio) ? null : `\u200c${campaignShipping.message}`;
            
            const options = await getMessageOptions(fileName, filePath, String(campaign.companyId), captionText || "");
            
            logger.info(`[CAMPAIGN-AUDIO-DEBUG] msgIdx=${msgIdx} | isAudio=${isAudio} | sendSeparately=${sendSeparately} | hasText=${hasText} | captionText=${captionText ? 'presente' : 'null'}`);
            
            if (options && Object.keys(options).length) {
              // Enviar texto primeiro se: sendMediaSeparately OU áudio (PTT não suporta caption)
              if ((sendSeparately || isAudio) && hasText) {
                logger.info(`[CAMPAIGN-AUDIO-DEBUG] Enviando TEXTO separado para ticket ${ticket.id}`);
                await simulateTyping(wbot, chatId, campaignShipping.message);
                const textMessage = await wbot.sendMessage(chatId, {
                  text: `\u200c${campaignShipping.message}`
                });
                lastSentWid = textMessage?.key?.id || lastSentWid;
                await verifyMessage(textMessage, ticket, contact, null, true, false, true); // isCampaign=true
              }
              
              logger.info(`[CAMPAIGN-AUDIO-DEBUG] Enviando MÍDIA para ticket ${ticket.id}`);
              const sentMessage = await wbot.sendMessage(chatId, { ...options });
              lastSentWid = sentMessage?.key?.id || lastSentWid;

              // FIX: Ensure caption is present in the returned message object so verifyMediaMessage can save it
              // Para campanhas com sendMediaSeparately OU áudio, não duplicar caption pois já foi enviado como mensagem separada
              if (sentMessage.message && options.caption && !(sendSeparately || isAudio)) {
                if (sentMessage.message.videoMessage) {
                  sentMessage.message.videoMessage.caption = options.caption;
                } else if (sentMessage.message.imageMessage) {
                  sentMessage.message.imageMessage.caption = options.caption;
                } else if (sentMessage.message.documentMessage) {
                  sentMessage.message.documentMessage.caption = options.caption;
                }
              }

              logger.info(`[CAMPAIGN-AUDIO-DEBUG] Salvando MÍDIA no banco para ticket ${ticket.id}`);
              await verifyMediaMessage(sentMessage, ticket, contact, null, false, true, wbot); // isCampaign=true
            }
          }
          // Fechar ticket se statusTicket for "closed"
          if (campaign?.statusTicket === 'closed' && ticket.status !== 'closed') {
            await ticket.update({ status: "closed" });
            logger.info(`[DispatchCampaign] Ticket #${ticket.id} fechado conforme configuração da campanha`);
          }
        }
        await campaignShipping.update({
          deliveredAt: moment(),
          status: 'delivered',
          wid: lastSentWid || null,
          metaStatus: lastSentWid ? 'sent' : null,
          attempts: (campaignShipping.attempts || 0) + 1
        });
        // sucesso: zera backoff e atualiza pacing da conexão
        resetBackoffOnSuccess(selectedWhatsappId);
        updatePacingOnSuccess(selectedWhatsappId, intervals);
      }
    }
    await verifyAndFinalizeCampaign(campaign);

    // Throttled: evita 1 broadcast completo por mensagem despachada
    emitCampaignUpdateThrottled(campaign.companyId, campaign);

    // Log de monitoramento anti-ban
    const now = moment();
    const hourStart = now.clone().startOf("hour");
    const dayStart = now.clone().startOf("day");
    const hourlyCount = await countDeliveredSince(selectedWhatsappId, hourStart.toISOString());
    const dailyCount = await countDeliveredSince(selectedWhatsappId, dayStart.toISOString());

    logger.info(
      `✅ [ANTI-BAN] Mensagem enviada | Campanha=${campaignId} | Contato=${campaignShipping.contact.name} | WhatsApp=${selectedWhatsappId} | Hora: ${hourlyCount}/${caps.capHourly} | Dia: ${dailyCount}/${caps.capDaily}`
    );
  } catch (err: any) {
    try {
      Sentry.captureException(err);
      logger.error(err.message);
      // Atualiza estado de backoff da conexão e reagenda este job
      const campaignId = job?.data?.campaignId;
      const currentCampaignShippingId = (job?.data as any)?.campaignShippingId;
      const campaign = campaignId ? await getCampaign(campaignId) : null;
      if (campaign) {
        // Se a campanha não está em andamento, não reagendar.
        if (campaign.status !== "EM_ANDAMENTO") {
          try {
            const record = currentCampaignShippingId ? await CampaignShipping.findByPk(currentCampaignShippingId) : null;
            if (record) {
              await record.update({ jobId: null });
            }
          } catch { }
          await verifyAndFinalizeCampaign(campaign);

          return;
        }

        const selectedWhatsappId: number = (job?.data as any)?.selectedWhatsappId || campaign.whatsappId;
        const whatsappForCaps = await Whatsapp.findByPk(selectedWhatsappId);
        const isOfficialForCaps = whatsappForCaps?.channelType === "official";
        const caps = await getCapBackoffSettings(campaign.companyId, isOfficialForCaps);
        updateBackoffOnError(selectedWhatsappId, caps, err?.message || "");
        const delayMs = getBackoffDeferDelayMs(selectedWhatsappId) || (caps.backoffPauseMinutes * 60 * 1000);
        const { campaignShippingId, contactListItemId, campaignData } = job.data as DispatchCampaignData;
        const record = await CampaignShipping.findByPk(campaignShippingId);
        if (record) {
          // Erro permanente da Meta: marca como falha sem reagendar
          if (isPermanentMetaError(err)) {
            await record.update({
              jobId: null,
              status: 'failed',
              attempts: (record.attempts || 0) + 1,
              lastError: `Erro permanente da Meta: ${extractMetaErrorDetail(err)}`,
              lastErrorAt: moment().toDate()
            });
            logger.error(`[CAMPAIGN FAILED][META] Falha permanente (sem retry). Campanha=${campaign.id}; Registro=${campaignShippingId}; Erro=${err?.message}`);
            await verifyAndFinalizeCampaign(campaign);
            return;
          }

          const newAttempts = (record.attempts || 0) + 1;
          const maxAttempts = 5;

          // Se excedeu tentativas máximas, marca como falha permanente
          if (newAttempts >= maxAttempts) {
            await record.update({
              jobId: null,
              status: 'failed',
              attempts: newAttempts,
              lastError: `Falha após ${maxAttempts} tentativas: ${extractMetaErrorDetail(err)}`,
              lastErrorAt: moment().toDate()
            });
            logger.error(`[CAMPAIGN FAILED] Campanha=${campaign.id}; Registro=${campaignShippingId}; Tentativas=${newAttempts}; Erro=${err?.message}`);
            await verifyAndFinalizeCampaign(campaign);
            return;
          }

          const nextJob = await campaignQueue.add(
            "DispatchCampaign",
            { campaignId: campaign.id, campaignShippingId, contactListItemId, selectedWhatsappId, campaignData },
            { delay: delayMs, removeOnComplete: true }
          );

          // Caso contrário, reagenda
          await record.update({
            jobId: String(nextJob.id),
            attempts: newAttempts,
            lastError: extractMetaErrorDetail(err),
            lastErrorAt: moment().toDate()
          });
        }
        logger.warn(`Erro no envio. Backoff aplicado e job reagendado em ${delayMs}ms. Campanha=${campaign.id}; Registro=${campaignShippingId}; Tentativa=${(record?.attempts || 0) + 1}`);
        return;
      }
    } catch (inner) {
      logger.error(`Erro ao aplicar backoff: ${inner?.message}`);
    }
    console.log(err.stack);
  }
}

async function handleLoginStatus(job) {
  const thresholdTime = new Date();
  thresholdTime.setMinutes(thresholdTime.getMinutes() - 5);

  await User.update({ online: false }, {
    where: {
      updatedAt: { [Op.lt]: thresholdTime },
      online: true,
    },
  });
}

async function handleResumeTicketsOutOfHour(job) {
  // logger.info("Buscando atendimentos perdidos nas filas");
  try {
    const companies = await Company.findAll({
      attributes: ['id', 'name'],
      where: {
        status: true
      },
      include: [
        {
          model: Whatsapp,
          attributes: ["id", "name", "status", "timeSendQueue", "sendIdQueue"],
          where: {
            timeSendQueue: { [Op.gt]: 0 }
          }
        },
      ]
    });

    companies.map(async c => {

      c.whatsapps.map(async w => {

        if (w.status === "CONNECTED") {
          var companyId = c.id;

          const moveQueue = w.timeSendQueue ? w.timeSendQueue : 0;
          const moveQueueId = w.sendIdQueue;
          const moveQueueTime = moveQueue;
          const idQueue = moveQueueId;
          const timeQueue = moveQueueTime;

          if (moveQueue > 0) {

            if (!isNaN(idQueue) && Number.isInteger(idQueue) && !isNaN(timeQueue) && Number.isInteger(timeQueue)) {

              const tempoPassado = moment().subtract(timeQueue, "minutes").utc().format();
              // const tempoAgora = moment().utc().format();

              // Carrega o ticket completo de uma vez (sem attributes:["id"]):
              // o payload emitido era o resultado de reload() com os mesmos
              // includes — assim a instância já sai pronta e elimina 1 SELECT
              // por ticket.
              const { count, rows: tickets } = await Ticket.findAndCountAll({
                where: {
                  status: "pending",
                  queueId: null,
                  companyId: companyId,
                  whatsappId: w.id,
                  updatedAt: {
                    [Op.lt]: tempoPassado
                  },
                  // isOutOfHour: false
                },
                include: [
                  {
                    model: Contact,
                    as: "contact",
                    attributes: ["id", "name", "number", "email", "profilePicUrl", "acceptAudioMessage", "active", "disableBot", "urlPicture", "lgpdAcceptedAt", "companyId"],
                    include: ["extraInfo", "tags"]
                  },
                  {
                    model: Queue,
                    as: "queue",
                    attributes: ["id", "name", "color"]
                  },
                  {
                    model: Whatsapp,
                    as: "whatsapp",
                    attributes: ["id", "name", "expiresTicket", "groupAsTicket"]
                  }
                ]
              });

              if (count > 0) {
                const io = getIO();
                // Promise.all: antes o map era fire-and-forget (sem await) e
                // cada ticket fazia update + reload. Agora: update mantém a
                // instância em memória já atualizada → emit direto, sem reload.
                await Promise.all(tickets.map(async ticket => {
                  try {
                    await ticket.update({
                      queueId: idQueue
                    });

                    await CreateLogTicketService({
                      userId: null,
                      queueId: idQueue,
                      ticketId: ticket.id,
                      type: "redirect"
                    });

                    io.of(`/workspace-${companyId}`)
                      // .to("notification")
                      // .to(ticket.id.toString())
                      .emit(`company-${companyId}-ticket`, {
                        action: "update",
                        ticket,
                        ticketId: ticket.id
                      });

                    // io.to("pending").emit(`company-${companyId}-ticket`, {
                    //   action: "update",
                    //   ticket,
                    // });

                    logger.info(`Atendimento Perdido: ${ticket.id} - Empresa: ${companyId}`);
                  } catch (ticketErr: any) {
                    // Falha em um ticket não pode abortar os demais
                    logger.error(`Atendimento Perdido: erro ao redirecionar ticket ${ticket.id} - Empresa: ${companyId}: ${ticketErr?.message}`);
                  }
                }));
              }
            } else {
              logger.info(`Condição não respeitada - Empresa: ${companyId}`);
            }
          }
        }
      });
    });
  } catch (e: any) {
    Sentry.captureException(e);
    logger.error("SearchForQueue -> VerifyQueue: error", e.message);
    throw e;
  }
};

async function handleVerifyQueue(job) {
  // logger.info("Buscando atendimentos perdidos nas filas");
  try {
    const companies = await Company.findAll({
      attributes: ['id', 'name'],
      where: {
        status: true
      },
      include: [
        {
          model: Whatsapp,
          attributes: ["id", "name", "status", "timeSendQueue", "sendIdQueue"]
        },
      ]
    });

    companies.map(async c => {

      c.whatsapps.map(async w => {

        if (w.status === "CONNECTED") {
          var companyId = c.id;

          const moveQueue = w.timeSendQueue ? w.timeSendQueue : 0;
          const moveQueueId = w.sendIdQueue;
          const moveQueueTime = moveQueue;
          const idQueue = moveQueueId;
          const timeQueue = moveQueueTime;

          if (moveQueue > 0) {

            if (!isNaN(idQueue) && Number.isInteger(idQueue) && !isNaN(timeQueue) && Number.isInteger(timeQueue)) {

              const tempoPassado = moment().subtract(timeQueue, "minutes").utc().format();
              // const tempoAgora = moment().utc().format();

              // Carrega o ticket completo de uma vez (sem attributes:["id"]):
              // o payload emitido era o resultado de reload() com os mesmos
              // includes — assim a instância já sai pronta e elimina 1 SELECT
              // por ticket.
              const { count, rows: tickets } = await Ticket.findAndCountAll({
                where: {
                  status: "pending",
                  queueId: null,
                  companyId: companyId,
                  whatsappId: w.id,
                  updatedAt: {
                    [Op.lt]: tempoPassado
                  },
                  // isOutOfHour: false
                },
                include: [
                  {
                    model: Contact,
                    as: "contact",
                    attributes: ["id", "name", "number", "email", "profilePicUrl", "acceptAudioMessage", "active", "disableBot", "urlPicture", "lgpdAcceptedAt", "companyId"],
                    include: ["extraInfo", "tags"]
                  },
                  {
                    model: Queue,
                    as: "queue",
                    attributes: ["id", "name", "color"]
                  },
                  {
                    model: Whatsapp,
                    as: "whatsapp",
                    attributes: ["id", "name", "expiresTicket", "groupAsTicket"]
                  }
                ]
              });

              if (count > 0) {
                const io = getIO();
                // Promise.all: antes o map era fire-and-forget (sem await) e
                // cada ticket fazia update + reload. Agora: update mantém a
                // instância em memória já atualizada → emit direto, sem reload.
                await Promise.all(tickets.map(async ticket => {
                  try {
                    await ticket.update({
                      queueId: idQueue
                    });

                    await CreateLogTicketService({
                      userId: null,
                      queueId: idQueue,
                      ticketId: ticket.id,
                      type: "redirect"
                    });

                    io.of(`/workspace-${companyId}`)
                      // .to("notification")
                      // .to(ticket.id.toString())
                      .emit(`company-${companyId}-ticket`, {
                        action: "update",
                        ticket,
                        ticketId: ticket.id
                      });

                    // io.to("pending").emit(`company-${companyId}-ticket`, {
                    //   action: "update",
                    //   ticket,
                    // });

                    logger.info(`Atendimento Perdido: ${ticket.id} - Empresa: ${companyId}`);
                  } catch (ticketErr: any) {
                    // Falha em um ticket não pode abortar os demais
                    logger.error(`Atendimento Perdido: erro ao redirecionar ticket ${ticket.id} - Empresa: ${companyId}: ${ticketErr?.message}`);
                  }
                }));
              }
            } else {
              logger.info(`Condição não respeitada - Empresa: ${companyId}`);
            }
          }
        }
      });
    });
  } catch (e: any) {
    Sentry.captureException(e);
    logger.error("SearchForQueue -> VerifyQueue: error", e.message);
    throw e;
  }
};

async function handleRandomUser() {
  // logger.info("Iniciando a randomização dos atendimentos...");

  const jobR = new CronJob('0 */2 * * * *', async () => {

    try {
      const companies = await Company.findAll({
        attributes: ['id', 'name'],
        where: {
          status: true
        },
        include: [
          {
            model: Queues,
            attributes: ["id", "name", "ativarRoteador", "tempoRoteador"],
            where: {
              ativarRoteador: true,
              tempoRoteador: {
                [Op.ne]: 0
              }
            }
          },
        ]
      });

      if (companies) {
        await Promise.all(companies.map(async c => {
          await Promise.all(c.queues.map(async q => {
            const { count, rows: tickets } = await Ticket.findAndCountAll({
              where: {
                companyId: c.id,
                status: "pending",
                queueId: q.id,
              },
            });

            //logger.info(`Localizado: ${count} filas para randomização.`);

            const getRandomUserId = (userIds) => {
              const randomIndex = Math.floor(Math.random() * userIds.length);
              return userIds[randomIndex];
            };

            // Function to fetch the User record by userId
            const findUserById = async (userId, companyId) => {
              try {
                const user = await User.findOne({
                  where: {
                    id: userId,
                    companyId
                  },
                });

                if (user && user?.profile === "user") {
                  if (user.online === true) {
                    return user.id;
                  } else {
                    // logger.info("USER OFFLINE");
                    return 0;
                  }
                } else {
                  // logger.info("ADMIN");
                  return 0;
                }

              } catch (errorV) {
                Sentry.captureException(errorV);
                logger.error("SearchForUsersRandom -> VerifyUsersRandom: error", errorV.message);
                throw errorV;
              }
            };

            if (count > 0) {
              // Hoist: queueId e companyId são fixos para todos os tickets desta fila/empresa
              const userQueues = await UserQueue.findAll({
                where: {
                  queueId: q.id,
                },
              });
              // Extract the userIds from the UserQueue records
              const userIds = userQueues.map((userQueue) => userQueue.userId);

              let settings = await CompaniesSettings.findOne({
                where: {
                  companyId: c.id
                }
              });
              const sendGreetingMessageOneQueues = settings.sendGreetingMessageOneQueues === "enabled" || false;

              for (const ticket of tickets) {
                const { userId } = ticket;
                const tempoRoteador = q.tempoRoteador;

                const contact = await ShowContactService(ticket.contactId, ticket.companyId);

                const tempoPassadoB = moment().subtract(tempoRoteador, "minutes").utc().toDate();
                const updatedAtV = new Date(ticket.updatedAt);

                if (!userId) {
                  // ticket.userId is null, randomly select one of the provided userIds
                  const randomUserId = getRandomUserId(userIds);


                  if (randomUserId !== undefined && await findUserById(randomUserId, ticket.companyId) > 0) {
                    // Update the ticket with the randomly selected userId
                    //ticket.userId = randomUserId;
                    //ticket.save();

                    if (sendGreetingMessageOneQueues) {
                      const ticketToSend = await ShowTicketService(ticket.id, ticket.companyId);

                      await SendWhatsAppMessage({ body: `\u200e *Assistente Virtual*:\nAguarde enquanto localizamos um atendente... Você será atendido em breve!`, ticket: ticketToSend });

                    }

                    await UpdateTicketService({
                      ticketData: { status: "pending", userId: randomUserId },
                      ticketId: ticket.id,
                      companyId: ticket.companyId,

                    });

                    //await ticket.reload();
                    logger.info(`Ticket ID ${ticket.id} atualizado para UserId ${randomUserId} - ${ticket.updatedAt}`);
                  } else {
                    //logger.info(`Ticket ID ${ticket.id} NOT updated with UserId ${randomUserId} - ${ticket.updatedAt}`);            
                  }

                } else if (userIds.includes(userId)) {
                  if (tempoPassadoB > updatedAtV) {
                    // ticket.userId is present and is in userIds, exclude it from random selection
                    const availableUserIds = userIds.filter((id) => id !== userId);

                    if (availableUserIds.length > 0) {
                      // Randomly select one of the remaining userIds
                      const randomUserId = getRandomUserId(availableUserIds);

                      if (randomUserId !== undefined && await findUserById(randomUserId, ticket.companyId) > 0) {
                        // Update the ticket with the randomly selected userId
                        //ticket.userId = randomUserId;
                        //ticket.save();

                        if (sendGreetingMessageOneQueues) {

                          const ticketToSend = await ShowTicketService(ticket.id, ticket.companyId);
                          await SendWhatsAppMessage({ body: "*Assistente Virtual*:\nAguarde enquanto localizamos um atendente... Você será atendido em breve!", ticket: ticketToSend });
                        };

                        await UpdateTicketService({
                          ticketData: { status: "pending", userId: randomUserId },
                          ticketId: ticket.id,
                          companyId: ticket.companyId,

                        });

                        logger.info(`Ticket ID ${ticket.id} atualizado para UserId ${randomUserId} - ${ticket.updatedAt}`);
                      } else {
                        //logger.info(`Ticket ID ${ticket.id} NOT updated with UserId ${randomUserId} - ${ticket.updatedAt}`);            
                      }

                    }
                  }
                }

              }
            }
          }));
        }));
      }
    } catch (e) {
      Sentry.captureException(e);
      logger.error("SearchForUsersRandom -> VerifyUsersRandom: error", e.message);
      throw e;
    }

  });

  jobR.start();
}

async function handleProcessLanes() {
  const job = new CronJob('*/1 * * * *', async () => {
    const companies = await Company.findAll({
      include: [
        {
          model: Plan,
          as: "plan",
          attributes: ["id", "name", "useKanban"],
          where: {
            useKanban: true
          }
        },
      ]
    });
    await Promise.all(companies.map(async c => {

      try {
        const companyId = c.id;

        const ticketTags = await TicketTag.findAll({
          include: [{
            model: Ticket,
            as: "ticket",
            where: {
              status: "open",
              fromMe: true,
              companyId
            },
            attributes: ["id", "contactId", "updatedAt", "whatsappId"]
          }, {
            model: Tag,
            as: "tag",
            attributes: ["id", "timeLane", "nextLaneId", "greetingMessageLane"],
            where: {
              companyId
            }
          }]
        })

        if (ticketTags.length > 0) {
          // Pré-carrega as próximas lanes em uma única query (evita N+1 no loop)
          const nextLaneIds = [...new Set(
            ticketTags
              .map(t => t?.tag?.nextLaneId)
              .filter((id): id is number => !isNil(id) && id > 0)
          )];
          const nextTags = nextLaneIds.length > 0
            ? await Tag.findAll({ where: { id: { [Op.in]: nextLaneIds } } })
            : [];
          const nextTagById = new Map(nextTags.map(tg => [tg.id, tg]));

          await Promise.all(ticketTags.map(async t => {
            if (!isNil(t?.tag.nextLaneId) && t?.tag.nextLaneId > 0 && t?.tag.timeLane > 0) {
              const nextTag = nextTagById.get(t.tag.nextLaneId);

              const dataLimite = new Date();
              dataLimite.setHours(dataLimite.getHours() - Number(t.tag.timeLane));
              const dataUltimaInteracaoChamado = new Date(t.ticket.updatedAt)

              if (dataUltimaInteracaoChamado < dataLimite) {
                await TicketTag.destroy({ where: { ticketId: t.ticketId, tagId: t.tagId } });
                await TicketTag.create({ ticketId: t.ticketId, tagId: nextTag.id });

                const whatsapp = await Whatsapp.findByPk(t.ticket.whatsappId);

                if (!isNil(nextTag.greetingMessageLane) && nextTag.greetingMessageLane !== "") {
                  const bodyMessage = nextTag.greetingMessageLane;

                  const contact = await Contact.findByPk(t.ticket.contactId);
                  const ticketUpdate = await ShowTicketService(t.ticketId, companyId);

                  await SendMessage(whatsapp, {
                    number: contact.number,
                    body: `${formatBody(bodyMessage, ticketUpdate)}`,
                    mediaPath: null,
                    companyId: companyId
                  },
                    contact.isGroup
                  )
                }
              }
            }
          }));
        }
      } catch (e: any) {
        Sentry.captureException(e);
        logger.error("Process Lanes -> Verify: error", e.message);
        throw e;
      }

    }));
  });
  job.start()
}

async function handleCloseTicketsAutomatic() {
  const job = new CronJob('*/1 * * * *', async () => {
    const companies = await Company.findAll({
      where: {
        status: true
      }
    });
    companies.map(async c => {

      try {
        const companyId = c.id;
        await ClosedAllOpenTickets(companyId);
      } catch (e: any) {
        Sentry.captureException(e);
        logger.error("ClosedAllOpenTickets -> Verify: error", e.message);
        throw e;
      }

    });
  });
  job.start()
}

async function handleWhatsapp() {
  const jobW = new CronJob('* 15 3 * * *', async () => {
    //*Whatsapp
    GetWhatsapp();
    jobW.stop();
  }, null, false, 'America/Sao_Paulo')
  jobW.start();
}

// Sync diário das tarifas Meta (pricing_analytics) → WabaPricingRates
// Atualiza o rate efetivo (cost/volume) por categoria em cada conexão oficial
async function handleWabaPricingSync() {
  const job = new CronJob('0 0 6 * * *', async () => {
    try {
      const result = await SyncAllWabaPricing();
      logger.info(
        `[WabaPricing] Sync diário concluído: ${result.synced} tarifas, ${result.errors} erros`
      );
    } catch (e: any) {
      logger.error(`[WabaPricing] Falha no sync diário: ${e.message}`);
    }
  }, null, false, 'America/Sao_Paulo');
  job.start();
}

// Conversions API (CTWA): envia à Meta os tickets de anúncio fechados.
// A cada 10 min — o fechamento acontece por vários caminhos, o job cobre todos.
async function handleCtwaConversions() {
  const job = new CronJob('0 */10 * * * *', async () => {
    try {
      const sent = await sendPendingCtwaConversions();
      if (sent) logger.info(`[CTWA] ${sent} conversões enviadas à Conversions API`);
    } catch (e: any) {
      logger.error(`[CTWA] Falha no envio de conversões: ${e.message}`);
    }
  }, null, false, 'America/Sao_Paulo');
  job.start();
}

// Healthcheck diário dos tokens Meta (Facebook/Instagram) via debug_token.
// Desconecta conexões com token inválido ou expirando em <7d; nunca reativa.
async function handleMetaTokenHealthCheck() {
  const job = new CronJob('0 0 7 * * *', async () => {
    try {
      const result = await runMetaTokenHealthCheck();
      logger.info(
        `[MetaTokenHealth] Verificação diária concluída: ${result.checked} checadas, ${result.disconnected} desconectadas, ${result.errors} erros`
      );
    } catch (e: any) {
      logger.error(`[MetaTokenHealth] Falha na verificação diária: ${e.message}`);
    }
  }, null, false, 'America/Sao_Paulo');
  job.start();
}

// Config. Aniversário: envio diário de parabéns para contatos com
// Contacts.birthdate == hoje. Só roda para empresas com
// CompaniesSettings.birthdayMessageEnabled = "enabled" e mensagem configurada.
// Horário padrão 08:00 (configurável via env BIRTHDAY_GREETING_CRON).
async function handleBirthdayGreetings() {
  const cronExpression = process.env.BIRTHDAY_GREETING_CRON || '0 0 8 * * *';
  const job = new CronJob(cronExpression, async () => {
    try {
      const { default: SendBirthdayGreetingsService } = await import(
        "./services/BirthdayGreetingService/SendBirthdayGreetingsService"
      );
      const result = await SendBirthdayGreetingsService();
      logger.info(
        `[BirthdayGreeting] Execução diária concluída: ${result.companies} empresas, ${result.sent} enviadas, ${result.skipped} puladas, ${result.errors} erros`
      );
    } catch (e: any) {
      logger.error(`[BirthdayGreeting] Falha na execução diária: ${e.message}`);
    }
  }, null, false, 'America/Sao_Paulo');
  job.start();
}
async function handleInvoiceCreate() {
  const job = new CronJob('0 * * * * *', async () => {


    const companies = await Company.findAll();
    companies.map(async c => {
      var dueDate = c.dueDate;
      const date = moment(dueDate).format();
      const timestamp = moment().format();
      const hoje = moment(moment()).format("DD/MM/yyyy");
      var vencimento = moment(dueDate).format("DD/MM/yyyy");

      var diff = moment(vencimento, "DD/MM/yyyy").diff(moment(hoje, "DD/MM/yyyy"));
      var dias = moment.duration(diff).asDays();

      if (dias < 20) {
        const plan = await Plan.findByPk(c.planId);

        const sql = `SELECT COUNT(*) mycount FROM "Invoices" WHERE "companyId" = ${c.id} AND "dueDate"::text LIKE '${moment(dueDate).format("yyyy-MM-DD")}%';`
        const invoice = await sequelize.query(sql,
          { type: QueryTypes.SELECT }
        );
        if (invoice[0]['mycount'] > 0) {

        } else {
          const sql = `INSERT INTO "Invoices" (detail, status, value, "updatedAt", "createdAt", "dueDate", "companyId")
          VALUES ('${plan.name}', 'open', '${plan.amount}', '${timestamp}', '${timestamp}', '${date}', ${c.id});`

          const invoiceInsert = await sequelize.query(sql,
            { type: QueryTypes.INSERT }
          );

          /*           let transporter = nodemailer.createTransport({
                      service: 'gmail',
                      auth: {
                        user: 'email@gmail.com',
                        pass: 'senha'
                      }
                    });
          
                    const mailOptions = {
                      from: 'heenriquega@gmail.com', // sender address
                      to: `${c.email}`, // receiver (use array of string for a list)
                      subject: 'Fatura gerada - Sistema', // Subject line
                      html: `Olá ${c.name} esté é um email sobre sua fatura!<br>
          <br>
          Vencimento: ${vencimento}<br>
          Valor: ${plan.value}<br>
          Link: ${process.env.FRONTEND_URL}/financeiro<br>
          <br>
          Qualquer duvida estamos a disposição!
                      `// plain text body
                    };
          
                    transporter.sendMail(mailOptions, (err, info) => {
                      if (err)
                        console.log(err)
                      else
                        console.log(info);
                    }); */

        }





      }

    });
  });
  job.start()
}


handleInvoiceCreate()

handleWhatsapp();
handleProcessLanes();
handleCloseTicketsAutomatic();
handleWabaPricingSync();
handleCtwaConversions();
handleMetaTokenHealthCheck();
handleBirthdayGreetings();

export async function startQueueProcess() {
  logger.info("Iniciando processamento de filas");
  startOfficialWebhookQueue();

  // ===== FILA BAILEYS (concurrency=1 - protege WebSocket único) =====
  logger.info("Iniciando fila Baileys com concurrency=1");
  baileysMessageQueue.process("SendMessage", 1, handleSendMessage);
  baileysMessageQueue.process("handleMessage", 1, async (job) => {
    const handleMessageJob = await import("./jobs/handleMessageQueue");
    return handleMessageJob.default.handle(job);
  });
  baileysMessageQueue.process("handleMessageAck", 1, async (job) => {
    const handleMessageAckJob = await import("./jobs/handleMessageAckQueue");
    return handleMessageAckJob.default.handle(job);
  });

  // ===== FILA API OFICIAL (concurrency=10 - HTTP pode processar em paralelo) =====
  logger.info("Iniciando fila API Oficial com concurrency=10");
  officialMessageQueue.process("SendMessage", 10, handleSendMessage);
  // API Oficial não precisa de handleMessage/handleMessageAck (usa webhook)

  // ===== FILAS DE CHAT AO VIVO (limite por conexão) =====
  logger.info("Iniciando filas de chat ao vivo com limite por conexão");
  baileysChatQueue.process("SendMessage", 1, handleSendMessage);
  officialChatQueue.process("SendMessage", 10, handleSendMessage);

  // Fila de Background para Avatares (Concurrency 5)
  contactAvatarQueue.process("RefreshAvatar", 5, async (job) => {
    try {
      const RefreshContactAvatarService = (await import("./services/ContactServices/RefreshContactAvatarService")).default;
      await RefreshContactAvatarService({
        contactId: job.data.contactId,
        companyId: job.data.companyId,
        whatsappId: job.data.whatsappId
      });
    } catch (e) {
      logger.error(`[AvatarQueue] Erro ao buscar avatar no background: ${e}`);
    }
  });

  scheduleMonitor.process("Verify", 1, handleVerifySchedules);

  // SendScheduledMessage interage com socket - concurrency=1
  sendScheduledMessages.process("SendMessage", 1, handleSendScheduledMessage);

  // VerifyCampaigns não interage com socket - pode ser paralelo
  campaignQueue.process("VerifyCampaignsDaatabase", 3, handleVerifyCampaigns);

  // ProcessCampaign interage com socket - concurrency=1
  campaignQueue.process("ProcessCampaign", 1, handleProcessCampaign);

  // PrepareContact interage com socket - concurrency=1
  campaignQueue.process("PrepareContact", 1, handlePrepareContact);

  // DispatchCampaign envia mensagens via socket - concurrency=1
  campaignQueue.process("DispatchCampaign", 1, handleDispatchCampaign);

  // VerifyLoginStatus não interage com socket - pode ser paralelo
  userMonitor.process("VerifyLoginStatus", 3, handleLoginStatus);

  // VerifyQueueStatus não interage com socket - pode ser paralelo
  queueMonitor.process("VerifyQueueStatus", 3, handleVerifyQueue);

  // ValidateContacts interage com socket - concurrency=1
  validateWhatsappContactsQueue.process("validateWhatsappContacts", 1, async (job) => {
    const validateJob = await import("./jobs/validateWhatsappContactsQueue");
    return validateJob.default.handle(job);
  });

  // SessionWindowRenewal usa fila dedicada e não depende mais do Bull global
  sessionWindowRenewalQueue.process(1, async (job) => {
    const renewalJob = await import("./jobs/SessionWindowRenewalJob");
    return renewalJob.default.handle(job);
  });

  leadScraperQueue.process("RunJob", 1, async (job) => {
    const { runScraperJob } = await import("./services/LeadScraper/LeadScraperJobService");
    return runScraperJob(job.data.jobId);
  });

  leadExportQueue.process("ExportBatch", 2, async (job) => {
    const { processLeadExport } = await import("./services/LeadScraper/LeadExportService");
    return processLeadExport(job.data);
  });

  scheduleMonitor.add(
    "Verify",
    {},
    {
      repeat: { cron: "0 * * * * *", key: "verify" },
      removeOnComplete: true
    }
  );

  campaignQueue.add(
    "VerifyCampaignsDaatabase",
    {},
    {
      repeat: { cron: "*/20 * * * * *", key: "verify-campaing" },
      removeOnComplete: true
    }
  );

  userMonitor.add(
    "VerifyLoginStatus",
    {},
    {
      repeat: { cron: "* * * * *", key: "verify-login" },
      removeOnComplete: true
    }
  );

  queueMonitor.add(
    "VerifyQueueStatus",
    {},
    {
      repeat: { cron: "0 * * * * *", key: "verify-queue" },
      removeOnComplete: true
    }
  );

  // Canal de e-mail (fila própria, não interfere no disparo de WhatsApp acima)
  setupEmailCampaignProcessors();
  await scheduleEmailCampaignVerification();

  // Drip sequences (fila própria, não interfere nas filas acima)
  setupDripSequenceProcessors();
  await scheduleDripSequenceVerification();

  // Automações Meta (comentário→DM, menção, referral) — fila própria
  setupMetaAutomationProcessors();

  // Retomada assíncrona de fluxos do FlowBuilder (smartDelay/waitReply)
  setupFlowResumeProcessors();
}
