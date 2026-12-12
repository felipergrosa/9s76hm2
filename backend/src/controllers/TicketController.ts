import { Request, Response } from "express";
import { getIO } from "../libs/socket";
import { Op } from "sequelize";
import Ticket from "../models/Ticket";
import AppError from "../errors/AppError";
import User from "../models/User";

import CreateTicketService from "../services/TicketServices/CreateTicketService";
import DeleteTicketService from "../services/TicketServices/DeleteTicketService";
import ListTicketsService from "../services/TicketServices/ListTicketsService";
import ShowTicketUUIDService from "../services/TicketServices/ShowTicketFromUUIDService";
import ShowTicketService from "../services/TicketServices/ShowTicketService";
import UpdateTicketService from "../services/TicketServices/UpdateTicketService";
import ListTicketsServiceKanban from "../services/TicketServices/ListTicketsServiceKanban";
import { GetSessionWindowStatus } from "../services/TicketServices/UpdateSessionWindowService";

import CreateLogTicketService from "../services/TicketServices/CreateLogTicketService";
import ShowLogTicketService from "../services/TicketServices/ShowLogTicketService";
import FindOrCreateATicketTrakingService from "../services/TicketServices/FindOrCreateATicketTrakingService";
import ListTicketsServiceReport from "../services/TicketServices/ListTicketsServiceReport";
import SetTicketMessagesAsRead from "../helpers/SetTicketMessagesAsRead";
import { Mutex } from "async-mutex";
import Queue from "../models/Queue";
import Tag from "../models/Tag";
import TicketTag from "../models/TicketTag";
import GetDefaultWhatsApp from "../helpers/GetDefaultWhatsApp";
import ShowContactService from "../services/ContactServices/ShowContactService";
import Chatbot from "../models/Chatbot";
import AIAgent from "../models/AIAgent";
import GetUserPersonalTagContactIds from "../helpers/GetUserPersonalTagContactIds";
import assertTicketVisibility from "../helpers/assertTicketVisibility";
import { FlowBuilderModel } from "../models/FlowBuilder";
import TriggerFlowService from "../services/TicketServices/TriggerFlowService";
import { createAuditLogFromRequest, AuditActions, AuditEntities } from "../helpers/AuditLogger";
import { hasPermissionAsync } from "../helpers/PermissionAdapter";

type IndexQuery = {
  searchParam: string;
  pageNumber: string;
  status: string;
  date?: string;
  dateStart?: string;
  dateEnd?: string;
  updatedAt?: string;
  showAll: string;
  withUnreadMessages?: string;
  queueIds?: string;
  tags?: string;
  users?: string;
  whatsapps: string;
  statusFilter: string;
  isGroup?: string;
  sortTickets?: string;
  searchOnMessages?: string;
  viewingUserId?: string;
  // Filtro por carteira: IDs de usuários donos de tag pessoal (#)
  walletUserIds?: string;
  // Gestão: permite admin ver tickets "open" de outros atendentes (bulk)
  viewOthersOpen?: string;
};

type IndexQueryReport = {
  searchParam: string;
  contactId: string;
  whatsappId: string;
  dateFrom: string;
  dateTo: string;
  status: string;
  queueIds: string;
  tags: string;
  users: string;
  page: string;
  pageSize: string;
  onlyRated: string;
};

const safeParseArray = (value: any): any[] => {
  if (!value) {
    return [];
  }

  try {
    if (Array.isArray(value)) {
      return value;
    }

    const parsed = JSON.parse(value);

    if (Array.isArray(parsed)) {
      return parsed;
    }

    if (parsed === null || parsed === undefined) {
      return [];
    }

    return [parsed];
  } catch (err) {
    return [];
  }
};

interface TicketData {
  contactId: number;
  status: string;
  queueId: number;
  userId: number;
  sendFarewellMessage?: boolean;
  whatsappId?: string;
}

export const index = async (req: Request, res: Response): Promise<Response> => {
  const {
    pageNumber,
    status,
    date,
    dateStart,
    dateEnd,
    updatedAt,
    searchParam,
    showAll,
    queueIds: queueIdsStringified,
    tags: tagIdsStringified,
    users: userIdsStringified,
    withUnreadMessages,
    whatsapps: whatsappIdsStringified,
    statusFilter: statusStringfied,
    sortTickets,
    searchOnMessages,
    walletUserIds: walletUserIdsStringified,
    viewOthersOpen
  } = req.query as IndexQuery;

  const userId = Number(req.user.id);
  const { companyId } = req.user;

  let queueIds: number[] = [];
  let tagsIds: number[] = [];
  let usersIds: number[] = [];
  let whatsappIds: number[] = [];
  let statusFilters: string[] = [];
  let walletUserIds: number[] = [];

  queueIds = safeParseArray(queueIdsStringified) as number[];
  tagsIds = safeParseArray(tagIdsStringified) as number[];
  usersIds = safeParseArray(userIdsStringified) as number[];
  whatsappIds = safeParseArray(whatsappIdsStringified) as number[];
  statusFilters = safeParseArray(statusStringfied) as string[];
  walletUserIds = safeParseArray(walletUserIdsStringified) as number[];

  const { tickets, count, hasMore } = await ListTicketsService({
    searchParam,
    tags: tagsIds,
    users: usersIds,
    pageNumber,
    status,
    date,
    dateStart,
    dateEnd,
    updatedAt,
    showAll,
    userId,
    queueIds,
    withUnreadMessages,
    whatsappIds,
    statusFilters,
    companyId,
    sortTickets,
    searchOnMessages,
    walletUserIds,
    viewOthersOpen
  });

  return res.status(200).json({ tickets, count, hasMore });
};

export const report = async (req: Request, res: Response): Promise<Response> => {
  const {
    searchParam,
    contactId,
    whatsappId: whatsappIdsStringified,
    dateFrom,
    dateTo,
    status: statusStringified,
    queueIds: queueIdsStringified,
    tags: tagIdsStringified,
    users: userIdsStringified,
    page: pageNumber,
    pageSize,
    onlyRated
  } = req.query as IndexQueryReport;


  const userId = String(req.user.id);
  const { companyId } = req.user;

  const walletResult = await GetUserPersonalTagContactIds(Number(userId), Number(companyId));
  const walletContactIds = walletResult.hasWalletRestriction ? walletResult.contactIds : null;
  const walletUserIds = walletResult.hasWalletRestriction
    ? [Number(userId), ...walletResult.managedUserIds]
    : null;

  let queueIds: number[] = [];
  let whatsappIds: string[] = [];
  let tagsIds: number[] = [];
  let usersIds: number[] = [];
  let statusIds: string[] = [];

  statusIds = safeParseArray(statusStringified) as string[];
  whatsappIds = safeParseArray(whatsappIdsStringified) as string[];
  queueIds = safeParseArray(queueIdsStringified) as number[];
  tagsIds = safeParseArray(tagIdsStringified) as number[];
  usersIds = safeParseArray(userIdsStringified) as number[];

  const { tickets, totalTickets } = await ListTicketsServiceReport(
    companyId,
    {
      searchParam,
      queueIds,
      tags: tagsIds,
      users: usersIds,
      status: statusIds,
      dateFrom,
      dateTo,
      userId,
      contactId,
      whatsappId: whatsappIds,
      onlyRated: onlyRated,
      walletContactIds,
      walletUserIds
    },
    +pageNumber,

    +pageSize
  );

  return res.status(200).json({ tickets, totalTickets });
};

export const kanban = async (req: Request, res: Response): Promise<Response> => {
  const {
    pageNumber,
    status,
    date,
    dateStart,
    dateEnd,
    updatedAt,
    searchParam,
    showAll,
    queueIds: queueIdsStringified,
    tags: tagIdsStringified,
    users: userIdsStringified,
    withUnreadMessages
  } = req.query as IndexQuery;



  const { companyId, profile, id } = req.user;
  const user = req.user as any;
  const managedUserIds = user.managedUserIds;
  const requestUserId = Number(id);

  let targetUserId = requestUserId;

  let queueIds: number[] = [];
  let tagsIds: number[] = [];
  let usersIds: number[] = [];

  if (queueIdsStringified) {
    queueIds = safeParseArray(queueIdsStringified) as number[];
  }
  if (tagIdsStringified) {
    tagsIds = safeParseArray(tagIdsStringified) as number[];
  }
  if (userIdsStringified) {
    usersIds = safeParseArray(userIdsStringified) as number[];
  }

  // Lógica de permissão para visualizar kanban de outro usuário
  const { viewingUserId } = req.query as IndexQuery;
  if (viewingUserId) {
    const vUserId = Number(viewingUserId);
    const superUser = (req.user as any).super;
    if (profile === "admin" || superUser === true) {
      targetUserId = vUserId;
    } else {
      const allowed = managedUserIds ? managedUserIds.map((uid: any) => Number(uid)) : [];
      if (allowed.includes(vUserId)) {
        targetUserId = vUserId;
      } else if (vUserId === requestUserId) {
        targetUserId = vUserId;
      } else {
        throw new AppError("ERR_NO_PERMISSION", 403);
      }
    }
  }

  const { tickets, count, hasMore } = await ListTicketsServiceKanban({
    searchParam,
    tags: tagsIds,
    users: usersIds,
    pageNumber,
    status,
    date,
    dateStart,
    dateEnd,
    updatedAt,
    showAll,
    userId: String(targetUserId),
    queueIds,
    withUnreadMessages,
    companyId
  });

  return res.status(200).json({ tickets, count, hasMore });
};

export const store = async (req: Request, res: Response): Promise<Response> => {
  const { contactId, status, userId, queueId, whatsappId }: TicketData = req.body;
  const { companyId } = req.user;

  const ticket = await CreateTicketService({
    contactId,
    status,
    userId,
    companyId,
    queueId,
    whatsappId
  });

  // Evento Socket.IO já emitido pelo CreateTicketService via ticketEventBus.publishTicketCreated

  // Log de auditoria (item 7 do plano: timeline por ticket)
  await createAuditLogFromRequest(req, AuditActions.CREATE, AuditEntities.TICKET, ticket.id);

  return res.status(200).json(ticket);
};

// ── Negócios (deals) no Kanban: tickets criados manualmente com isDeal ──────

interface DealData {
  contactId: number;
  tagId?: number | null;
  userId?: number | null;
  dealTitle?: string;
  value?: number | string | null;
  dealDescription?: string;
}

const parseDealValue = (value: number | string | null | undefined): number => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new AppError("ERR_INVALID_DEAL_VALUE", 400);
  }
  return parsed;
};

export const storeDeal = async (req: Request, res: Response): Promise<Response> => {
  const { contactId, tagId, userId, dealTitle, value, dealDescription }: DealData = req.body;
  const { companyId, id: requestUserId } = req.user;

  const contactIdNumber = Number(contactId);
  if (!Number.isInteger(contactIdNumber) || contactIdNumber <= 0) {
    throw new AppError("ERR_CONTACT_ID_REQUIRED", 400);
  }

  const parsedValue = parseDealValue(value);

  // Garante que o contato pertence à empresa
  const contact = await ShowContactService(contactIdNumber, companyId);

  // Fase (tag kanban) opcional, validada por empresa
  let laneTag: Tag | null = null;
  if (tagId) {
    laneTag = await Tag.findOne({ where: { id: Number(tagId), companyId } });
    if (!laneTag) {
      throw new AppError("ERR_NO_TAG_FOUND", 404);
    }
  }

  // Conexão é opcional para negócios (coluna aceita null)
  let whatsappId: number | null = null;
  try {
    const defaultWhatsapp = await GetDefaultWhatsApp(undefined, companyId, Number(requestUserId));
    whatsappId = defaultWhatsapp?.id ?? null;
  } catch (err) {
    whatsappId = null;
  }

  const ticket = await Ticket.create({
    contactId: contact.id,
    companyId,
    whatsappId,
    userId: userId ? Number(userId) : null,
    status: "pending",
    isGroup: !!contact.isGroup,
    isBot: false,
    unreadMessages: 0,
    isDeal: true,
    value: parsedValue,
    dealTitle: dealTitle ? String(dealTitle).trim() : null,
    dealDescription: dealDescription ? String(dealDescription) : null
  } as any);

  if (laneTag) {
    await TicketTag.create({ ticketId: ticket.id, tagId: laneTag.id, companyId });
  }

  const fullTicket = await ShowTicketService(ticket.id, companyId);

  const io = getIO();
  io.of(`/workspace-${companyId}`)
    .emit(`company-${companyId}-ticket`, {
      action: "create",
      ticket: fullTicket
    });

  await createAuditLogFromRequest(req, AuditActions.CREATE, AuditEntities.TICKET, ticket.id);

  return res.status(201).json(fullTicket);
};

export const updateDeal = async (req: Request, res: Response): Promise<Response> => {
  const { ticketId } = req.params;
  const { companyId } = req.user;
  const { dealTitle, value, dealDescription, userId }: DealData = req.body;

  const ticket = await Ticket.findOne({ where: { id: ticketId, companyId, isDeal: true } });
  if (!ticket) {
    throw new AppError("ERR_NO_TICKET_FOUND", 404);
  }

  const aclUser = await User.findByPk(req.user.id);
  await assertTicketVisibility(ticket, aclUser, companyId);

  const updatePayload: any = {};
  if (dealTitle !== undefined) updatePayload.dealTitle = dealTitle ? String(dealTitle).trim() : null;
  if (dealDescription !== undefined) updatePayload.dealDescription = dealDescription ? String(dealDescription) : null;
  if (userId !== undefined) updatePayload.userId = userId ? Number(userId) : null;
  if (value !== undefined) updatePayload.value = parseDealValue(value);

  await ticket.update(updatePayload);

  const fullTicket = await ShowTicketService(ticket.id, companyId);

  const io = getIO();
  io.of(`/workspace-${companyId}`)
    .emit(`company-${companyId}-ticket`, {
      action: "update",
      ticket: fullTicket
    });

  await createAuditLogFromRequest(req, AuditActions.UPDATE, AuditEntities.TICKET, ticketId);

  return res.status(200).json(fullTicket);
};

export const removeDeal = async (req: Request, res: Response): Promise<Response> => {
  const { ticketId } = req.params;
  const { id: userId, companyId } = req.user;

  const ticket = await Ticket.findOne({ where: { id: ticketId, companyId, isDeal: true } });
  if (!ticket) {
    throw new AppError("ERR_NO_TICKET_FOUND", 404);
  }

  const aclUser = await User.findByPk(userId);
  await assertTicketVisibility(ticket, aclUser, companyId);

  await DeleteTicketService(ticketId, userId, companyId);

  const io = getIO();
  io.of(`/workspace-${companyId}`)
    .emit(`company-${companyId}-ticket`, {
      action: "delete",
      ticketId: +ticketId,
      oldStatus: ticket.status
    });

  await createAuditLogFromRequest(req, AuditActions.DELETE, AuditEntities.TICKET, ticketId);

  return res.status(200).json({ message: "deal deleted" });
};

export const transferToBot = async (req: Request, res: Response): Promise<Response> => {
  const { ticketId } = req.params;
  const { companyId } = req.user;
  const { queueId } = req.body as { queueId?: number | string };

  const parsedQueueId = Number(queueId);
  if (!Number.isInteger(parsedQueueId) || parsedQueueId <= 0) {
    throw new AppError("ERR_QUEUE_ID_REQUIRED", 400);
  }

  const queue = await Queue.findOne({
    where: { id: parsedQueueId, companyId },
    include: [
      {
        model: Chatbot,
        as: "chatbots",
        attributes: ["id"],
        required: false
      }
    ]
  });

  if (!queue) {
    throw new AppError("ERR_QUEUE_NOT_FOUND", 404);
  }

  const hasChatbots = Array.isArray((queue as any).chatbots) && (queue as any).chatbots.length > 0;
  const hasRag = Boolean((queue as any).ragCollection && String((queue as any).ragCollection).trim());

  let hasAgent = false;
  if (!hasChatbots && !hasRag) {
    const agents = await AIAgent.findAll({
      where: {
        companyId,
        status: "active"
      },
      attributes: ["queueIds"]
    });
    hasAgent = agents.some(agent => Array.isArray((agent as any).queueIds) && (agent as any).queueIds.includes(parsedQueueId));
  }

  if (!hasChatbots && !hasRag && !hasAgent) {
    throw new AppError("ERR_QUEUE_HAS_NO_BOT", 400);
  }

  // Trava de visibilidade antes de transferir
  const [ticketForAcl, aclUser] = await Promise.all([
    Ticket.findOne({
      where: { id: ticketId, companyId },
      attributes: ["id", "userId", "whatsappId", "contactId"]
    }),
    User.findByPk(req.user.id)
  ]);
  if (!ticketForAcl) {
    throw new AppError("ERR_NO_TICKET_FOUND", 404);
  }
  await assertTicketVisibility(ticketForAcl, aclUser, companyId);

  const mutex = new Mutex();
  const { ticket } = await mutex.runExclusive(async () => {
    const result = await UpdateTicketService({
      ticketData: {
        queueId: parsedQueueId,
        status: "bot",
        isBot: true,
        userId: null,
        isTransfered: false
      } as any,
      ticketId,
      companyId
    });
    return result;
  });

  return res.status(200).json(ticket);
};

export const show = async (req: Request, res: Response): Promise<Response> => {
  const { ticketId } = req.params;
  const { id: userId, companyId } = req.user as any;

  const [ticket, user] = await Promise.all([
    ShowTicketService(ticketId, companyId),
    User.findByPk(userId)
  ]);

  // Trava canônica de visibilidade (dono/gerenciado/carteira/conexão/ghost)
  // — antes só aplicada se o usuário tinha carteira ou modo exclude (IDOR)
  await assertTicketVisibility(ticket, user, companyId);

  await CreateLogTicketService({
    userId,
    ticketId,
    type: "access"
  });

  return res.status(200).json(ticket);
};

export const showLog = async (req: Request, res: Response): Promise<Response> => {
  const { ticketId } = req.params;
  const { id: userId, companyId } = req.user;

  const [ticketForAcl, aclUser] = await Promise.all([
    Ticket.findOne({
      where: { id: ticketId, companyId },
      attributes: ["id", "userId", "whatsappId", "contactId"]
    }),
    User.findByPk(userId)
  ]);
  if (!ticketForAcl) {
    throw new AppError("ERR_NO_TICKET_FOUND", 404);
  }
  await assertTicketVisibility(ticketForAcl, aclUser, companyId);

  const log = await ShowLogTicketService({ ticketId, companyId });

  return res.status(200).json(log);
};

export const showFromUUID = async (
  req: Request,
  res: Response
): Promise<Response> => {
  const { uuid } = req.params;
  const { id: userId, companyId } = req.user as any;

  const [ticket, user] = await Promise.all([
    ShowTicketUUIDService(uuid, companyId),
    User.findByPk(userId)
  ]);

  // Trava canônica ANTES de qualquer efeito colateral — antes o
  // SetTicketMessagesAsRead rodava antes da checagem e o check de carteira
  // só disparava para usuários com tag pessoal (IDOR).
  await assertTicketVisibility(ticket, user, companyId);

  if (ticket.whatsappId && ticket.unreadMessages > 0) {
    await SetTicketMessagesAsRead(ticket);
  }
  await CreateLogTicketService({
    userId,
    ticketId: ticket.id,
    type: "access"
  });

  return res.status(200).json(ticket);
};

export const update = async (
  req: Request,
  res: Response
): Promise<Response> => {
  const { ticketId } = req.params;
  const ticketData: TicketData = req.body;
  const { companyId } = req.user;

  // Trava de visibilidade: escrita só em ticket visível ao requisitante
  const [ticketForAcl, aclUser] = await Promise.all([
    Ticket.findOne({
      where: { id: ticketId, companyId },
      attributes: ["id", "userId", "whatsappId", "contactId"]
    }),
    User.findByPk(req.user.id)
  ]);
  if (!ticketForAcl) {
    throw new AppError("ERR_NO_TICKET_FOUND", 404);
  }
  await assertTicketVisibility(ticketForAcl, aclUser, companyId);

  // Validação de tenant ANTES de repassar: userId/queueId devem pertencer à empresa
  if (ticketData.userId !== undefined && ticketData.userId !== null) {
    const targetUser = await User.findOne({ where: { id: ticketData.userId, companyId } });
    if (!targetUser) {
      throw new AppError("ERR_NO_USER_FOUND", 404);
    }
  }
  if (ticketData.queueId !== undefined && ticketData.queueId !== null) {
    const targetQueue = await Queue.findOne({ where: { id: ticketData.queueId, companyId } });
    if (!targetQueue) {
      throw new AppError("ERR_QUEUE_NOT_FOUND", 404);
    }
  }

  const mutex = new Mutex();
  const { ticket } = await mutex.runExclusive(async () => {
    const result = await UpdateTicketService({
      ticketData,
      ticketId,
      companyId
    });
    return result;
  });

  // Log de auditoria (item 7 do plano: timeline por ticket)
  const updateAction = ticketData.status === "closed"
    ? AuditActions.TICKET_CLOSE
    : ticketData.userId !== undefined || ticketData.queueId !== undefined
      ? AuditActions.TICKET_TRANSFER
      : AuditActions.UPDATE;
  await createAuditLogFromRequest(req, updateAction, AuditEntities.TICKET, ticketId, {
    status: ticketData.status,
    userId: ticketData.userId,
    queueId: ticketData.queueId
  });

  return res.status(200).json(ticket);
};

export const remove = async (
  req: Request,
  res: Response
): Promise<Response> => {
  const { ticketId } = req.params;
  const { id: userId, companyId } = req.user;

  // Validação de tenant + visibilidade ANTES de qualquer escrita
  const [ticketForAcl, aclUser] = await Promise.all([
    ShowTicketService(ticketId, companyId),
    User.findByPk(userId)
  ]);
  await assertTicketVisibility(ticketForAcl, aclUser, companyId);

  const ticket = await DeleteTicketService(ticketId, userId, companyId);

  const io = getIO();

  io.of(`/workspace-${companyId}`)
    .emit(`company-${companyId}-ticket`, {
      action: "delete",
      ticketId: +ticketId,
      oldStatus: ticket.status
    });

  // Log de auditoria (item 7 do plano: timeline por ticket)
  await createAuditLogFromRequest(req, AuditActions.DELETE, AuditEntities.TICKET, ticketId);

  return res.status(200).json({ message: "ticket deleted" });
};

export const bulkProcess = async (req: Request, res: Response): Promise<Response> => {
  const { companyId, id: currentUserId } = req.user;
  const {
    ticketIds,
    responseType,
    responseMessage,
    aiAgentId,
    windowTemplates,
    kanbanLaneId,
    tagIds,
    newStatus,
    closeTicket,
    addNote,
    queueId,
    userId        // ID do usuário para atribuir os tickets
  } = req.body;

  try {
    // Validações
    if (!Array.isArray(ticketIds) || ticketIds.length === 0) {
      return res.status(400).json({ error: "ticketIds é obrigatório e deve ser um array" });
    }

    if (!responseType || !['none', 'standard', 'ai', 'manual'].includes(responseType)) {
      return res.status(400).json({ error: "responseType inválido" });
    }

    if (
      ['standard', 'manual'].includes(responseType) &&
      (typeof responseMessage !== "string" || !responseMessage.trim())
    ) {
      return res.status(400).json({ error: "Digite a mensagem de resposta" });
    }

    if (responseType === 'ai' && !aiAgentId) {
      return res.status(400).json({ error: "aiAgentId é obrigatório quando responseType é 'ai'" });
    }

    // Enforcement granular: a rota só garante "tickets.bulk-process" (abrir o modal).
    // Cada ação solicitada exige a permissão específica — mesma regra do frontend
    // (BulkProcessTicketsModal desabilita cada campo sem a permissão correspondente).
    // O req.user do token não traz o model completo, então buscamos o usuário.
    const currentUser = await User.findByPk(req.user.id);
    const requiredPermissions: string[] = [];
    if (newStatus) requiredPermissions.push("tickets.bulk-edit-status");
    if (queueId !== undefined && queueId !== null) requiredPermissions.push("tickets.bulk-edit-queue");
    if (userId !== undefined && userId !== null) requiredPermissions.push("tickets.bulk-edit-user");
    if (Array.isArray(tagIds) && tagIds.length > 0) requiredPermissions.push("tickets.bulk-edit-tags");
    if (kanbanLaneId !== undefined && kanbanLaneId !== null) requiredPermissions.push("tickets.bulk-edit-tags");
    if (responseType !== 'none') requiredPermissions.push("tickets.bulk-edit-response");
    if (closeTicket) requiredPermissions.push("tickets.bulk-edit-close");
    if (addNote) requiredPermissions.push("tickets.bulk-edit-notes");

    for (const permission of requiredPermissions) {
      // hasPermissionAsync já resolve admin/super (acesso total) e permissões via Roles
      if (!(await hasPermissionAsync(currentUser, permission))) {
        throw new AppError(`ERR_NO_PERMISSION: ${permission}`, 403);
      }
    }

    // Importar service dinamicamente para evitar circular dependency
    const BulkProcessTicketsService = (await import("../services/TicketServices/BulkProcessTicketsService")).default;

    const processing = BulkProcessTicketsService({
      ticketIds,
      companyId,
      userId: Number(currentUserId),
      responseType,
      responseMessage,
      aiAgentId,
      windowTemplates: windowTemplates || undefined,
      kanbanLaneId,
      tagIds,
      newStatus,
      closeTicket,
      addNote,
      queueId,
      assignedUserId: userId ? Number(userId) : undefined // Usuário para atribuir tickets
    });

    // O envio é espaçado por conexão e pode passar do timeout do navegador (30s).
    // Erros de validação saem nos primeiros instantes; lotes longos continuam em
    // segundo plano e o resultado chega pelo evento bulk-process-complete.
    const result = await Promise.race([
      processing,
      new Promise<null>(resolve => setTimeout(() => resolve(null), 15000))
    ]);

    if (!result) {
      processing.catch(error =>
        console.error("[BulkProcess] Erro em segundo plano:", error)
      );
      return res.status(202).json({ background: true });
    }

    return res.status(200).json(result);
  } catch (error: any) {
    console.error("[BulkProcess] Erro:", error);
    // Preserva o statusCode de AppError (ex.: 403 de permissão granular)
    const statusCode = error instanceof AppError ? error.statusCode : 500;
    return res.status(statusCode).json({ error: error.message || "Erro ao processar tickets em massa" });
  }
};

export const closeAll = async (req: Request, res: Response): Promise<Response> => {
  const { companyId, id: userId } = req.user;
  const { status }: TicketData = req.body;
  const io = getIO();

  // Escopo de visibilidade: sem visão ampla, só fecha tickets próprios,
  // sem dono ou de supervisionados — antes fechava todos da empresa.
  const aclUser = await User.findByPk(userId);
  const walletResult = await GetUserPersonalTagContactIds(Number(userId), Number(companyId));
  const canViewAllUsers =
    aclUser?.super === true ||
    aclUser?.profile === "admin" ||
    (aclUser ? await hasPermissionAsync(aclUser, "tickets.view-all-users") : false);

  const whereScope: any = { companyId, status };
  if (!canViewAllUsers) {
    const managedUserIds = walletResult.managedUserIds || [];
    whereScope[Op.or] = [
      { userId: Number(userId) },
      { userId: null },
      ...(managedUserIds.length > 0 ? [{ userId: { [Op.in]: managedUserIds } }] : [])
    ];
  }

  const { rows: tickets } = await Ticket.findAndCountAll({
    where: whereScope,
    order: [["updatedAt", "DESC"]]
  });

  tickets.forEach(async ticket => {

    const ticketData = {
      status: "closed",
      userId: ticket.userId || null,
      queueId: ticket.queueId || null,
    };

    await ticket.update(ticketData);

  });

  return res.status(200).json();
};

/**
 * Retorna o status da janela de sessão de 24h (API Oficial WhatsApp Business)
 * Usado para exibir o contador no frontend
 */
export const getSessionWindow = async (
  req: Request,
  res: Response
): Promise<Response> => {
  const { ticketId } = req.params;
  const { companyId } = req.user;

  const [ticketForAcl, aclUser] = await Promise.all([
    Ticket.findOne({
      where: { id: ticketId, companyId },
      attributes: ["id", "userId", "whatsappId", "contactId"]
    }),
    User.findByPk(req.user.id)
  ]);
  if (!ticketForAcl) {
    throw new AppError("ERR_NO_TICKET_FOUND", 404);
  }
  await assertTicketVisibility(ticketForAcl, aclUser, companyId);

  const sessionStatus = await GetSessionWindowStatus(Number(ticketId), companyId);

  return res.status(200).json(sessionStatus);
};

/**
 * Marca notificação como lida (zera unreadMessages do ticket)
 * Usado pelo popover de notificações para dispensar notificação
 * sem fechar o ticket, apenas marcando mensagens como lidas
 */
export const markNotificationAsRead = async (
  req: Request,
  res: Response
): Promise<Response> => {
  const { ticketId } = req.params;
  const { companyId } = req.user;

  const ticket = await Ticket.findOne({
    where: { id: ticketId, companyId }
  });

  if (!ticket) {
    throw new AppError("Ticket não encontrado", 404);
  }

  const aclUser = await User.findByPk(req.user.id);
  await assertTicketVisibility(ticket, aclUser, companyId);

  // Marcar mensagens como lidas (zera unreadMessages)
  if (ticket.whatsappId && ticket.unreadMessages > 0) {
    await SetTicketMessagesAsRead(ticket);
  }

  return res.status(200).json({ success: true });
};

/**
 * Marca todas as notificações como lidas (zera unreadMessages de todos os tickets com unread > 0)
 * Usado pelo botão "Limpar todas" no popover de notificações
 */
export const markAllNotificationsAsRead = async (
  req: Request,
  res: Response
): Promise<Response> => {
  const { companyId, id: userId } = req.user;

  // Buscar apenas tickets visíveis ao usuário — antes zerava unread de
  // TODOS os tickets da empresa, apagando o badge dos outros atendentes
  const tickets = await Ticket.findAll({
    where: {
      companyId,
      unreadMessages: { [Op.gt]: 0 },
      [Op.or]: [{ userId }, { userId: null }]
    }
  });

  // Filtra apenas tickets elegíveis (mesmas condições do loop serial anterior)
  const eligibleTickets = tickets.filter(
    ticket => ticket.whatsappId && ticket.unreadMessages > 0
  );

  // Marcar tickets como lidos em paralelo, em lotes de 5 para não sobrecarregar
  // a sessão do WhatsApp. allSettled garante que falhas individuais não abortem o resto.
  const BATCH_SIZE = 5;
  for (let i = 0; i < eligibleTickets.length; i += BATCH_SIZE) {
    const batch = eligibleTickets.slice(i, i + BATCH_SIZE);
    const results = await Promise.allSettled(batch.map(t => SetTicketMessagesAsRead(t)));
    results.forEach((result, idx) => {
      if (result.status === "rejected") {
        console.error(`Erro ao marcar ticket ${batch[idx].id} como lido:`, result.reason);
      }
    });
  }

  return res.status(200).json({ success: true, count: tickets.length });
};

/**
 * Lista os fluxos do FlowBuilder disponíveis para disparo manual no ticket.
 * Endpoint próprio (e não GET /flowbuilder) porque atendentes não costumam
 * ter a permissão "flowbuilder.view" — aqui basta "tickets.view".
 * Também devolve o estado atual do ticket para o modal avisar quando já
 * houver um fluxo em execução (overwrite exige confirmação no front).
 */
export const listTicketFlows = async (
  req: Request,
  res: Response
): Promise<Response> => {
  const { ticketId } = req.params;
  const { companyId } = req.user;

  // findOne direto: a listagem não pode disparar os side-effects de abertura
  // do ShowTicketService (sync de histórico/refresh de avatar)
  const ticket = await Ticket.findOne({
    where: { id: ticketId, companyId },
    attributes: ["id", "flowStopped", "flowWebhook", "lastFlowId", "userId", "whatsappId", "contactId"]
  });
  if (!ticket) {
    throw new AppError("ERR_NO_TICKET_FOUND", 404);
  }

  const aclUser = await User.findByPk(req.user.id);
  await assertTicketVisibility(ticket, aclUser, companyId);

  const flows = await FlowBuilderModel.findAll({
    where: { company_id: companyId, active: true },
    attributes: ["id", "name", "active", "status"],
    order: [["name", "ASC"]]
  });

  return res.status(200).json({
    flows,
    inFlow:
      Boolean(ticket.flowStopped) &&
      (Boolean(ticket.flowWebhook) || Boolean(ticket.lastFlowId)),
    currentFlowId: ticket.flowStopped ? Number(ticket.flowStopped) : null
  });
};

/**
 * Dispara manualmente um fluxo do FlowBuilder no ticket ("Disparar Fluxo").
 * Body: { flowId, force? } — force=true sobrescreve um fluxo em execução.
 */
export const triggerFlow = async (
  req: Request,
  res: Response
): Promise<Response> => {
  const { ticketId } = req.params;
  const { flowId, force } = req.body as { flowId?: number; force?: boolean };
  const { companyId, id: userId } = req.user;

  const [ticketForAcl, aclUser] = await Promise.all([
    Ticket.findOne({
      where: { id: ticketId, companyId },
      attributes: ["id", "userId", "whatsappId", "contactId"]
    }),
    User.findByPk(userId)
  ]);
  if (!ticketForAcl) {
    throw new AppError("ERR_NO_TICKET_FOUND", 404);
  }
  await assertTicketVisibility(ticketForAcl, aclUser, companyId);

  const ticket = await TriggerFlowService({
    ticketId,
    flowId,
    companyId,
    userId: Number(userId),
    force: Boolean(force)
  });

  return res.status(200).json(ticket);
};