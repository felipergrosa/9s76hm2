import { Op, Filterable, col, fn } from "sequelize";
import { parseISO, startOfDay, endOfDay } from "date-fns";
import Ticket from "../../models/Ticket";
import UserQueue from "../../models/UserQueue";
import User from "../../models/User";
import Contact from "../../models/Contact";
import Queue from "../../models/Queue";

import { intersection } from "lodash";
import GetUserPersonalTagContactIds from "../../helpers/GetUserPersonalTagContactIds";
import { hasPermissionAsync } from "../../helpers/PermissionAdapter";

interface Request {
  dateStart: string;
  dateEnd: string;
  status?: string[];
  userId: string;
  queuesIds?: string[];
  companyId: string | number;
  showAll?: string | boolean;
  profile?: string;
}

const TicketsQueuesService = async ({
  dateStart,
  dateEnd,
  status,
  userId,
  queuesIds,
  companyId,
  showAll,
  profile
}: Request): Promise<Ticket[]> => {
  let whereCondition: Filterable["where"] = {
    // [Op.or]: [{ userId }, { status: "pending" }]
  };

  const includeCondition = [
    {
      model: Contact,
      as: "contact",
      attributes: ["id", "name", "number", "profilePicUrl", "companyId", "urlPicture"]
    },
    {
      model: User,
      as: "user",
      attributes: ["id", "name", "profile"]
    },
    {
      model: Queue,
      as: "queue"
    }
  ];

  // const isExistsQueues = await Queue.count({ where: { companyId } });
  // // eslint-disable-next-line eqeqeq
  // if (isExistsQueues) {
  //   const queues = await UserQueue.findAll({
  //     where: {
  //       userId
  //     }
  //   });
  //   let queuesIdsUser = queues.map(q => q.queueId);

  //   if (queuesIds) {
  //     const newArray: number[] = [];
  //     queuesIds.forEach(i => {
  //       const idx = queuesIdsUser.indexOf(+i);
  //       if (idx) {
  //         newArray.push(+i);
  //       }
  //     });
  //     queuesIdsUser = newArray;
  //   }

  //   whereCondition = {
  //     ...whereCondition,
  //     queueId: {
  //       [Op.in]: queuesIdsUser
  //     }
  //   };
  // }

  // eslint-disable-next-line eqeqeq
 
  if (status) {

    const maxTicketsFilter: any[] | null = [];
    // Filtra por companyId: antes o GROUP BY varria tickets abertos de todas
    // as empresas a cada request (scan desnecessário e mais lento a cada carga)
    const maxTicketIds = await Ticket.findAll({
      where: {       
        status: "open",
        companyId
      },
      group: ['companyId','contactId','queueId', 'whatsappId'],
      attributes: ['companyId','contactId','queueId', 'whatsappId', [fn('max', col('id')), 'id']],
    });
    if (maxTicketIds) {
      maxTicketsFilter.push(maxTicketIds.map(t => t.id));
    }
    // }

    
    const contactsIntersection: number[] = intersection(...maxTicketsFilter);

    whereCondition = {
      ...whereCondition,
      id: {
        [Op.in]: contactsIntersection
      }
    };
  }

  // Visibilidade de tickets de outros usuários: somente visão ampla
  // (admin/super/tickets.view-all-users), supervisor em modo "exclude"
  // (todos exceto os excluídos) ou supervisor "include" (gerenciados).
  // Antes: qualquer profile != "user" recebia TODOS os tickets da empresa
  // e o filtro por usuário era feito apenas no frontend.
  const user = await User.findByPk(userId);
  const walletResult = await GetUserPersonalTagContactIds(+userId, +companyId);
  const canViewAllUsers =
    profile === "admin" ||
    user?.super === true ||
    (user ? await hasPermissionAsync(user, "tickets.view-all-users") : false);
  const isExcludeSupervisor =
    walletResult.supervisorViewMode === "exclude" &&
    (walletResult.excludedUserIds?.length ?? 0) > 0;

  if (isExcludeSupervisor) {
    whereCondition = {
      ...whereCondition,
      [Op.or]: [
        { userId: { [Op.notIn]: walletResult.excludedUserIds } },
        { userId: +userId },
        { userId: null }
      ]
    } as any;
  } else if (!canViewAllUsers) {
    const managedUserIds = walletResult.managedUserIds || [];
    whereCondition = {
      ...whereCondition,
      [Op.or]: [
        { userId: +userId },
        { userId: null },
        ...(managedUserIds.length > 0 ? [{ userId: { [Op.in]: managedUserIds } }] : [])
      ]
    } as any;
  }

  // Restrição por conexão: usuários com allowedConnectionIds só veem
  // tickets das conexões permitidas (espelha ListTicketsService).
  if (user && !user.super) {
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

  // Ghost Mode: tickets de usuários isPrivate ocultos para todos, exceto o próprio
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
  
  const tickets = await Ticket.findAll({
    where: {
      ...whereCondition,
      // queueId: {
      //   [Op.in]: queuesIdsUser
      // },
      companyId
    },
    include: includeCondition,
    order: [["updatedAt", "DESC"]]
  });

  return tickets;
};

export default TicketsQueuesService;
