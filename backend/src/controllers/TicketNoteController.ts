import * as Yup from "yup";
import { Request, Response } from "express";
import AppError from "../errors/AppError";
import TicketNote from "../models/TicketNote";
import Ticket from "../models/Ticket";
import Contact from "../models/Contact";
import User from "../models/User";
import assertTicketVisibility from "../helpers/assertTicketVisibility";

import ListTicketNotesService from "../services/TicketNoteService/ListTicketNotesService";
import CreateTicketNoteService from "../services/TicketNoteService/CreateTicketNoteService";
import UpdateTicketNoteService from "../services/TicketNoteService/UpdateTicketNoteService";
import ShowTicketNoteService from "../services/TicketNoteService/ShowTicketNoteService";
import FindAllTicketNotesService from "../services/TicketNoteService/FindAllTicketNotesService";
import DeleteTicketNoteService from "../services/TicketNoteService/DeleteTicketNoteService";
import FindNotesByContactIdAndTicketId from "../services/TicketNoteService/FindNotesByContactIdAndTicketId";

type IndexQuery = {
  searchParam: string;
  pageNumber: string;
};

type StoreTicketNoteData = {
  note: string;
  userId: number;
  contactId: number | 0;
  ticketId: number | 0;
  id?: number | string;
};

type UpdateTicketNoteData = {
  note: string;
  id?: number | string;
  userId?: number | 0;
  contactId?: number | 0;
  ticketId?: number | 0;
};

type QueryFilteredNotes = {
  contactId: number | string;
  ticketId: number | string;
};

export const index = async (req: Request, res: Response): Promise<Response> => {
  const { searchParam, pageNumber } = req.query as IndexQuery;
  const { companyId, id: userId } = req.user;

  const { ticketNotes, count, hasMore } = await ListTicketNotesService({
    searchParam,
    pageNumber,
    companyId,
    user: await User.findByPk(userId)
  });

  return res.json({ ticketNotes, count, hasMore });
};

export const list = async (req: Request, res: Response): Promise<Response> => {
  const { companyId } = req.user;
  const ticketNotes: TicketNote[] = await FindAllTicketNotesService(companyId);

  return res.status(200).json(ticketNotes);
};

export const store = async (req: Request, res: Response): Promise<Response> => {
  const newTicketNote: StoreTicketNoteData = req.body;
  const { id: userId, companyId } = req.user;

  const schema = Yup.object().shape({
    note: Yup.string().required()
  });

  try {
    await schema.validate(newTicketNote);
  } catch (err) {
    throw new AppError(err.message);
  }

  // Validação de tenant ANTES de criar: ticket/contato devem pertencer à empresa
  if (newTicketNote.ticketId) {
    const ticket = await Ticket.findOne({ where: { id: newTicketNote.ticketId, companyId } });
    if (!ticket) {
      throw new AppError("ERR_NO_TICKET_FOUND", 404);
    }
    // Trava de visibilidade: não anota em ticket alheio
    const aclUser = await User.findByPk(userId);
    await assertTicketVisibility(ticket, aclUser, companyId);
  }
  if (newTicketNote.contactId) {
    const contact = await Contact.findOne({ where: { id: newTicketNote.contactId, companyId } });
    if (!contact) {
      throw new AppError("ERR_NO_CONTACT_FOUND", 404);
    }
  }

  const ticketNote = await CreateTicketNoteService({
    ...newTicketNote,
    userId,
    companyId
  });

  return res.status(200).json(ticketNote);
};

export const show = async (req: Request, res: Response): Promise<Response> => {
  const { id } = req.params;
  const { companyId } = req.user;

  const ticketNote = await ShowTicketNoteService(id, companyId);

  // Trava de visibilidade via ticket da nota
  if (ticketNote?.ticketId) {
    const [ticket, aclUser] = await Promise.all([
      Ticket.findOne({
        where: { id: ticketNote.ticketId, companyId },
        attributes: ["id", "userId", "whatsappId", "contactId"]
      }),
      User.findByPk(req.user.id)
    ]);
    if (ticket) {
      await assertTicketVisibility(ticket, aclUser, companyId);
    }
  }

  return res.status(200).json(ticketNote);
};

export const update = async (
  req: Request,
  res: Response
): Promise<Response> => {
  const ticketNote: UpdateTicketNoteData = req.body;
  const { companyId } = req.user;

  const schema = Yup.object().shape({
    note: Yup.string()
  });

  try {
    await schema.validate(ticketNote);
  } catch (err) {
    throw new AppError(err.message);
  }

  // Trava de visibilidade via ticket da nota antes de alterar
  if (ticketNote.id) {
    const existingNote = await ShowTicketNoteService(ticketNote.id, companyId);
    if (existingNote?.ticketId) {
      const [ticket, aclUser] = await Promise.all([
        Ticket.findOne({
          where: { id: existingNote.ticketId, companyId },
          attributes: ["id", "userId", "whatsappId", "contactId"]
        }),
        User.findByPk(req.user.id)
      ]);
      if (ticket) {
        await assertTicketVisibility(ticket, aclUser, companyId);
      }
    }
  }

  const recordUpdated = await UpdateTicketNoteService(ticketNote, companyId);

  return res.status(200).json(recordUpdated);
};

export const remove = async (
  req: Request,
  res: Response
): Promise<Response> => {
  const { id } = req.params;
  const { companyId } = req.user;

  if (req.user.profile !== "admin") {
    throw new AppError("ERR_NO_PERMISSION", 403);
  }

  await DeleteTicketNoteService(id, companyId);

  return res.status(200).json({ message: "Observação removida" });
};

export const findFilteredList = async (
  req: Request,
  res: Response
): Promise<Response> => {
  try {
    const { contactId, ticketId } = req.query as QueryFilteredNotes;
    const { companyId, id: userId } = req.user;

    // Trava de visibilidade: notas internas só de tickets visíveis
    const [ticket, aclUser] = await Promise.all([
      Ticket.findOne({
        where: { id: Number(ticketId), companyId },
        attributes: ["id", "userId", "whatsappId", "contactId"]
      }),
      User.findByPk(userId)
    ]);
    if (ticket) {
      await assertTicketVisibility(ticket, aclUser, companyId);
    }

    const notes: TicketNote[] = await FindNotesByContactIdAndTicketId({
      contactId,
      ticketId,
      companyId
    });

    return res.status(200).json(notes);
  } catch (e) {
    if (e instanceof AppError) {
      return res.status(e.statusCode).json({ message: e.message });
    }
    return res.status(500).json({ message: e });
  }
};
