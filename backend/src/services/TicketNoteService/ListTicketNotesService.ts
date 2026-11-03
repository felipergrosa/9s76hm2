import { Sequelize, Op } from "sequelize";
import TicketNote from "../../models/TicketNote";
import Ticket from "../../models/Ticket";
import User from "../../models/User";
import GetUserPersonalTagContactIds from "../../helpers/GetUserPersonalTagContactIds";
import { hasPermissionAsync } from "../../helpers/PermissionAdapter";

interface Request {
  searchParam?: string;
  pageNumber?: string;
  companyId: number;
  user?: User;
}

interface Response {
  ticketNotes: TicketNote[];
  count: number;
  hasMore: boolean;
}

const ListTicketNotesService = async ({
  searchParam = "",
  pageNumber = "1",
  companyId,
  user
}: Request): Promise<Response> => {
  const whereCondition: any = {
    companyId,
    [Op.or]: [
      {
        note: Sequelize.where(
          Sequelize.fn("LOWER", Sequelize.col("note")),
          "LIKE",
          `%${searchParam.toLowerCase().trim()}%`
        )
      }
    ]
  };

  // Escopo de visibilidade: notas internas só de tickets que o usuário pode
  // ver. Notas de contato (ticketId vazio/sem match no join) passam porque
  // $ticket.userId$ fica NULL — antes a listagem expunha anotações de
  // qualquer atendimento da empresa para quem tinha tickets.view.
  const scopeConditions: any[] = [];
  if (user) {
    const userId = Number(user.id);
    const canViewAllUsers =
      user.super === true ||
      user.profile === "admin" ||
      (await hasPermissionAsync(user, "tickets.view-all-users"));

    if (!canViewAllUsers) {
      const walletResult = await GetUserPersonalTagContactIds(userId, companyId);
      const managedUserIds = (walletResult.managedUserIds || []).map(Number);
      const isExcludeSupervisor =
        walletResult.supervisorViewMode === "exclude" &&
        (walletResult.excludedUserIds?.length ?? 0) > 0;

      if (isExcludeSupervisor) {
        scopeConditions.push({
          [Op.or]: [
            { "$ticket.userId$": { [Op.notIn]: walletResult.excludedUserIds } },
            { "$ticket.userId$": null }
          ]
        });
      } else {
        scopeConditions.push({
          [Op.or]: [
            { "$ticket.userId$": userId },
            { "$ticket.userId$": null },
            ...(managedUserIds.length > 0
              ? [{ "$ticket.userId$": { [Op.in]: managedUserIds } }]
              : [])
          ]
        });
      }

      // Ghost mode: notas de tickets de usuários isPrivate ocultas (exceto o dono)
      const privateUsers = await User.findAll({
        where: { companyId, isPrivate: true },
        attributes: ["id"]
      });
      const privateUserIds = privateUsers.map(u => u.id);
      if (privateUserIds.length > 0) {
        scopeConditions.push({
          [Op.or]: [
            { "$ticket.userId$": { [Op.notIn]: privateUserIds } },
            { "$ticket.userId$": userId },
            { "$ticket.userId$": null }
          ]
        });
      }
    }

    // Conexão: notas de tickets em conexões não permitidas ficam ocultas
    const allowedConnectionIds = user.allowedConnectionIds || [];
    if (!user.super && allowedConnectionIds.length > 0) {
      scopeConditions.push({
        [Op.or]: [
          { "$ticket.whatsappId$": { [Op.in]: allowedConnectionIds } },
          { "$ticket.whatsappId$": null }
        ]
      });
    }
  }

  if (scopeConditions.length > 0) {
    whereCondition[Op.and] = scopeConditions;
  }

  const limit = 20;
  const offset = limit * (+pageNumber - 1);

  const { count, rows: ticketNotes } = await TicketNote.findAndCountAll({
    where: whereCondition,
    include: [
      {
        model: Ticket,
        as: "ticket",
        attributes: [],
        required: false
      }
    ],
    limit,
    offset,
    distinct: true,
    order: [["createdAt", "DESC"]]
  });

  const hasMore = count > offset + ticketNotes.length;

  return {
    ticketNotes,
    count,
    hasMore
  };
};

export default ListTicketNotesService;
