import { getIO } from "../../libs/socket";
import Whatsapp from "../../models/Whatsapp";
import Ticket from "../../models/Ticket";
import { Op } from "sequelize";
import { add } from "date-fns";
import UpdateTicketService from "../TicketServices/UpdateTicketService";

/**
 * Fecha tickets importados que ficaram pendentes após a importação de
 * histórico e notifica o frontend para atualizar a lista.
 * Chamado pelo WhatsAppController (fluxo de importação por conexão).
 */
export const closeTicketsImported = async (whatsappId) => {
  const tickets = await Ticket.findAll({
    where: {
      status: 'pending',
      whatsappId,
      imported: { [Op.lt]: +add(new Date(), { hours: +5 }) }
    }
  })

  for (const ticket of tickets) {
    await new Promise(r => setTimeout(r, 200)); // Delay menor
    await UpdateTicketService({ ticketData: { status: "closed" }, ticketId: ticket.id, companyId: ticket.companyId })
  }
  let whatsApp = await Whatsapp.findByPk(whatsappId);
  whatsApp.update({ statusImportMessages: null })
  const io = getIO();
  io.of(`/workspace-${whatsApp.companyId}`)
    .emit(`importMessages-${whatsApp.companyId}`, {
      action: "refresh",
    });
}
