import { Op, Filterable } from "sequelize";
import { parseISO, startOfDay, endOfDay } from "date-fns";
import Ticket from "../../models/Ticket";
import UsersQueues from "../../models/UserQueue";
import User from "../../models/User";
import Contact from "../../models/Contact";
import Queue from "../../models/Queue";
import GetUserPersonalTagContactIds from "../../helpers/GetUserPersonalTagContactIds";
import FindCompanySettingOneService from "../CompaniesSettings/FindCompanySettingOneService";
import { hasPermissionAsync } from "../../helpers/PermissionAdapter";

interface Request {
  dateStart: string;
  dateEnd: string;
  status?: string[];
  userId: string;
  queuesIds?: string[];
  companyId: string | number;
  showAll?: string | boolean;
}

const TicketsQueuesService = async ({
  dateStart,
  dateEnd,
  status,
  userId,
  queuesIds,
  companyId,
  showAll
}: Request): Promise<Ticket[]> => {
  const user = await User.findByPk(userId, { include: ["queues"] });
  if (!user) throw new Error("ERR_USER_NOT_FOUND");

  // Consultas independentes em paralelo (antes eram sequenciais)
  const [isExistsQueues, userQueues, settings, walletResult] = await Promise.all([
    Queue.count({ where: { companyId } }),
    UsersQueues.findAll({ where: { userId } }),
    FindCompanySettingOneService({ companyId, column: "enableLGPD" }),
    GetUserPersonalTagContactIds(+userId, +companyId)
  ]);

  let whereCondition: Filterable["where"] = {
    // [Op.or]: [{ userId }, { status: "pending" }]
  };

  const includeCondition = [
    {
      model: User,
      as: "user",
      attributes: ["id", "name", "profile", "online", "profileImage", "color"],
    },
    {
      model: Contact,
      as: "contact",
      attributes: ["id", "name", "number", "profilePicUrl", "companyId", "urlPicture"]
    },
    {
      model: Queue,
      as: "queue",
      attributes: ["id", "name", "color"]
    },
    {
      association: "whatsapp",
      attributes: ["id", "name", "color"]
    }

  ];
  // "Sem fila": flag legada allTicket OU permissão granular tickets.view-all
  // concedida via Role/ACL (fase 3 — antes só a flag era honrada).
  const showTicketWithoutQueue =
    user.allTicket === "enable" ||
    (await hasPermissionAsync(user, "tickets.view-all"));

  // Visão ampla: admin/super (showAll) OU permissão tickets.view-all-users
  // (flag legada allUserChat ou Role/ACL). Sem ela, tickets atribuídos a
  // outros usuários não podem aparecer no painel — independente do status.
  const canViewAllUsers =
    showAll === "true" ||
    (await hasPermissionAsync(user, "tickets.view-all-users"));

  if (isExistsQueues) {
    let allowedQueueIds = userQueues.map(q => q.queueId);

    // Se o usuário passou filtros de fila específicos via query
    if (queuesIds && queuesIds.length > 0) {
      const filteredIds = queuesIds
        .map(id => +id)
        .filter(id => allowedQueueIds.includes(id) || canViewAllUsers);
      allowedQueueIds = filteredIds;
    }

    if (canViewAllUsers) {
      if (allowedQueueIds.length > 0) {
        // Admin filtrando por filas específicas
        whereCondition.queueId = {
          [Op.or]: [
            { [Op.in]: allowedQueueIds },
            ...(showTicketWithoutQueue && !queuesIds ? [null] : [])
          ]
        };
      } else if (!showTicketWithoutQueue) {
        // Admin sem filtro de fila mas sem permissão de 'sem fila'
        whereCondition.queueId = { [Op.ne]: null };
      }
      // Se for admin, showAll e showTicketWithoutQueue, não aplica filtro de queueId (vê tudo)
    } else {
      // Usuário comum: sempre restrito às suas filas
      whereCondition.queueId = {
        [Op.or]: [
          { [Op.in]: allowedQueueIds.length > 0 ? allowedQueueIds : [0] },
          ...(showTicketWithoutQueue ? [null] : [])
        ]
      };
    }
  }

  const isLGPDEnabled = settings[0]?.enableLGPD === "enabled";

  // Status "campaign" é tratado em query separada: disparos de campanha
  // criam um ticket por contato e acumulam aos milhares — trazer todos
  // travava o carregamento do painel. Buscamos só os mais recentes.
  const activeStatuses = isLGPDEnabled && canViewAllUsers
    ? ["open", "pending", "lgpd"]
    : ["open", "pending"];

  whereCondition = {
    ...whereCondition,
    companyId
  };

  if (dateStart && dateEnd) {
    whereCondition = {
      ...whereCondition,
      createdAt: {
        [Op.between]: [
          +startOfDay(parseISO(dateStart)),
          +endOfDay(parseISO(dateEnd))
        ]
      }
    };
  }

  // Aplica restrição de carteiras (wallet) - mesmo padrão de ListTicketsService
  // walletResult já foi buscado em paralelo no início

  // Supervisor em modo "exclude": vê TODOS os tickets exceto os dos usuários
  // excluídos — mesmo comportamento de showAll para a regra de userId.
  const isExcludeSupervisor =
    walletResult.supervisorViewMode === "exclude" &&
    (walletResult.excludedUserIds?.length ?? 0) > 0;

  // Modo EXCLUDE: admin vê tudo EXCETO tickets dos usuários excluídos
  if (walletResult.excludedUserIds && walletResult.excludedUserIds.length > 0) {
    whereCondition = {
      [Op.and]: [
        whereCondition,
        {
          [Op.or]: [
            { userId: { [Op.notIn]: walletResult.excludedUserIds } },
            { userId: +userId }, // Sempre vê os próprios tickets
            { userId: null } // Tickets sem atribuição
          ]
        }
      ]
    } as any;
  } else if (walletResult.hasWalletRestriction) {
    const allowedContactIds = walletResult.contactIds;
    const allowedUserIds = [+userId, ...(walletResult.managedUserIds || [])];

    const orConditions: any[] = [
      { contactId: { [Op.in]: allowedContactIds.length > 0 ? allowedContactIds : [0] } },
      { userId: { [Op.in]: allowedUserIds.length > 0 ? allowedUserIds : [+userId] } }
    ];

    if (walletResult.managedUserIds && walletResult.managedUserIds.length > 0) {
      orConditions.push({ userId: null });
    }

    whereCondition = {
      [Op.and]: [
        whereCondition,
        {
          [Op.or]: orConditions
        }
      ]
    } as any;
  } else if (!canViewAllUsers && !isExcludeSupervisor) {
    // FALLBACK: Se não tem restrição de carteira e NÃO é admin (showAll!=true),
    // aplica restrição padrão de usuário: ver apenas os seus, os sem dono
    // (pendentes) e os dos supervisionados (modo include) — antes o fallback
    // ignorava managedUserIds e escondia tickets dos gerenciados.
    const managedUserIds = walletResult.managedUserIds || [];
    whereCondition = {
      [Op.and]: [
        whereCondition,
        {
          [Op.or]: [
            { userId: +userId },
            { userId: null },
            ...(managedUserIds.length > 0
              ? [{ userId: { [Op.in]: managedUserIds.map((id: any) => Number(id)) } }]
              : [])
          ]
        }
      ]
    } as any;
  }

  // REGRA PRINCIPAL: Ticket atribuído a outro usuário só pode ser visto pelo
  // atendente, por supervisores que gerenciam esse atendente (modo "include"),
  // OU por quem tem visão ampla (admin/superadmin/tickets.view-all-users).
  // Ticket de outro usuário NÃO pode aparecer em nenhum status — antes o escape
  // "status ∉ [open,group]" deixava pendentes/LGPD de outros atendentes vazarem
  // para a lane deles no /moments (ex.: contato na carteira do solicitante).
  if (!canViewAllUsers && !isExcludeSupervisor) {
    // Usar walletResult que já tem a lógica correta de supervisorViewMode
    const supervisorViewMode = walletResult.supervisorViewMode || "include";
    const managedUserIds = walletResult.managedUserIds || [];
    const isSupervisor = supervisorViewMode === "include" && managedUserIds.length > 0;

    let userOrConditions: any[] = [
      { userId: +userId }, // Meus tickets (sempre vejo os meus)
      { userId: null } // Tickets sem atribuição (pendentes)
    ];

    // Se for supervisor no modo "include", também vê tickets dos supervisionados
    // No modo "exclude", os usuários já estão filtrados por excludedUserIds nas linhas 111-124
    if (isSupervisor) {
      const managedIds = managedUserIds.map((id: any) => Number(id));
      userOrConditions.push({ userId: { [Op.in]: managedIds } });
    }

    whereCondition = {
      [Op.and]: [
        whereCondition,
        {
          [Op.or]: userOrConditions
        }
      ]
    } as any;
  }

  // Filtro de Conexões: usuários com allowedConnectionIds só veem tickets
  // das conexões permitidas — mesmo modelo do ListTicketsService. Antes o
  // /moments ignorava essa restrição e exibia pendentes/tickets de conexões
  // que o usuário não pode acessar (ex.: "Financeiro" para a Bruna).
  // Aplicado também a quem tem visão ampla: a permissão é por USUÁRIO dono
  // do ticket, não por conexão (super é a única exceção, igual à listagem).
  if (!user.super) {
    const allowedConnectionIds = user.allowedConnectionIds || [];
    if (allowedConnectionIds.length > 0) {
      whereCondition = {
        [Op.and]: [
          whereCondition,
          { whatsappId: { [Op.in]: allowedConnectionIds } }
        ]
      } as any;
    }
  }

  // Ghost Mode (usuários privados): tickets de atendentes isPrivate ficam
  // ocultos para todos, exceto para o próprio dono — espelha ListTicketsService.
  const privateUsers = await User.findAll({
    where: { companyId, isPrivate: true },
    attributes: ["id"]
  });
  const privateUserIds = privateUsers.map(u => u.id);

  if (privateUserIds.length > 0) {
    whereCondition = {
      [Op.and]: [
        whereCondition,
        {
          [Op.or]: [
            { userId: { [Op.notIn]: privateUserIds } },
            { userId: +userId },
            { userId: null }
          ]
        }
      ]
    } as any;
  }

  // Duas queries em paralelo: tickets ativos (open/pending/lgpd) com limite
  // de segurança alto, e tickets de campanha limitados aos mais recentes.
  // findAll no lugar de findAndCountAll: o count era descartado. Ordenação
  // por coluna de join removida (impedia índice); o frontend reagrupa.
  const ACTIVE_LIMIT = 2000;
  const CAMPAIGN_LIMIT = 300;

  const [activeTickets, campaignTickets] = await Promise.all([
    Ticket.findAll({
      where: { ...whereCondition, status: { [Op.in]: activeStatuses } },
      include: includeCondition,
      order: [["updatedAt", "DESC"]],
      limit: ACTIVE_LIMIT
    }),
    Ticket.findAll({
      where: { ...whereCondition, status: "campaign" },
      include: includeCondition,
      order: [["updatedAt", "DESC"]],
      limit: CAMPAIGN_LIMIT
    })
  ]);

  return [...activeTickets, ...campaignTickets];
};

export default TicketsQueuesService;
