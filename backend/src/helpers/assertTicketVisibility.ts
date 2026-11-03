import AppError from "../errors/AppError";
import Ticket from "../models/Ticket";
import User from "../models/User";
import GetUserPersonalTagContactIds from "./GetUserPersonalTagContactIds";
import { hasPermissionAsync } from "./PermissionAdapter";
import { withCache } from "../utils/serviceCache";

/**
 * Regra canônica de visibilidade de UM ticket (espelha ListTicketsService +
 * o frontend canViewTicketConversation):
 *
 * - super → vê tudo
 * - admin ou permissão "tickets.view-all-users" (allUserChat/Role) → vê tudo
 * - supervisor modo "exclude" → vê todos exceto os excluídos
 * - supervisor modo "include" → vê os próprios + gerenciados
 * - usuário comum → só os próprios e os sem dono (pending)
 * - carteira (tag pessoal): ticket sem dono só se o contato estiver na carteira
 * - conexão: allowedConnectionIds restringe whatsappId (todos exceto super)
 * - ghost: ticket de usuário isPrivate só para o próprio dono (strict, até admin)
 *
 * Lança AppError 403 quando o usuário não pode ver o ticket.
 */
const assertTicketVisibility = async (
  ticket: Ticket,
  user: User,
  companyId: number
): Promise<void> => {
  // Fail-closed: sem usuário resolvido, ninguém vê
  if (!user) {
    throw new AppError("FORBIDDEN_TICKET_ACCESS", 403);
  }
  const userId = Number(user.id);
  const ownerId = ticket.userId ? Number(ticket.userId) : null;

  // Filtro de conexão (mesma regra do ListTicketsService)
  if (!user.super) {
    const allowedConnectionIds = user.allowedConnectionIds || [];
    if (
      allowedConnectionIds.length > 0 &&
      ticket.whatsappId &&
      !allowedConnectionIds.includes(ticket.whatsappId)
    ) {
      throw new AppError("FORBIDDEN_TICKET_ACCESS", 403);
    }
  }

  // Ghost Mode: dono isPrivate só pode ser visto pelo próprio dono
  if (ownerId && ownerId !== userId) {
    const privateUsers = await withCache(
      `privateUsers:${companyId}`,
      async () => {
        const users = await User.findAll({
          where: { companyId, isPrivate: true },
          attributes: ["id"]
        });
        return users;
      },
      60000
    );
    if (privateUsers.some(u => u.id === ownerId)) {
      throw new AppError("FORBIDDEN_TICKET_ACCESS", 403);
    }
  }

  const canViewAllUsers =
    user.super === true ||
    user.profile === "admin" ||
    (await hasPermissionAsync(user, "tickets.view-all-users"));

  if (canViewAllUsers) {
    return;
  }

  const walletResult = await GetUserPersonalTagContactIds(userId, companyId);
  const managedUserIds = (walletResult.managedUserIds || []).map(Number);

  const isExcludeSupervisor =
    walletResult.supervisorViewMode === "exclude" &&
    (walletResult.excludedUserIds?.length ?? 0) > 0;

  if (isExcludeSupervisor) {
    if (ownerId && walletResult.excludedUserIds.includes(ownerId)) {
      throw new AppError("FORBIDDEN_TICKET_ACCESS", 403);
    }
    return;
  }

  if (ownerId) {
    // Ticket atribuído: só dono ou supervisor do dono
    if (ownerId === userId || managedUserIds.includes(ownerId)) {
      return;
    }
    throw new AppError("FORBIDDEN_TICKET_ACCESS", 403);
  }

  // Ticket sem dono: com restrição de carteira, só contatos da carteira
  if (walletResult.hasWalletRestriction) {
    const contactIds = walletResult.contactIds || [];
    if (!contactIds.includes(Number(ticket.contactId))) {
      throw new AppError("FORBIDDEN_TICKET_ACCESS", 403);
    }
  }
};

export default assertTicketVisibility;
