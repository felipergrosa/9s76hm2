import { Request, Response } from "express";
import * as Yup from "yup";
import AppError from "../errors/AppError";
import fs from "fs";
import GetTicketWbot from "../helpers/GetTicketWbot";
import SetTicketMessagesAsRead from "../helpers/SetTicketMessagesAsRead";
import { getIO } from "../libs/socket";
import { emitToCompanyRoom } from "../libs/socketEmit";
import logger from "../utils/logger";
import Message from "../models/Message";
import Ticket from "../models/Ticket";
import assertTicketVisibility from "../helpers/assertTicketVisibility";
import Queue from "../models/Queue";
import User from "../models/User";
import Whatsapp from "../models/Whatsapp";
import path from "path";
import { isNil } from "lodash";
import { Mutex } from "async-mutex";
import { Op } from "sequelize";

import ListMessagesService from "../services/MessageServices/ListMessagesService";
import ShowTicketService from "../services/TicketServices/ShowTicketService";
import DeleteWhatsAppMessage from "../services/WbotServices/DeleteWhatsAppMessage";
import DeleteWhatsAppMessageUnified from "../services/WbotServices/DeleteWhatsAppMessageUnified";
import SendWhatsAppMessage from "../services/WbotServices/SendWhatsAppMessage";
import SendWhatsAppMessageUnified from "../services/WbotServices/SendWhatsAppMessageUnified";
import SendWhatsAppMediaUnified from "../services/WbotServices/SendWhatsAppMediaUnified";
import CreateMessageService from "../services/MessageServices/CreateMessageService";
import { sendFacebookMessageMedia } from "../services/FacebookServices/sendFacebookMessageMedia";

import sendFaceMessage from "../services/FacebookServices/sendFacebookMessage";
import sendTelegramMessage from "../services/TelegramServices/sendTelegramMessage";

import ShowPlanCompanyService from "../services/CompanyService/ShowPlanCompanyService";
import ListMessagesServiceAll from "../services/MessageServices/ListMessagesServiceAll";
import ShowContactService from "../services/ContactServices/ShowContactService";
import FindOrCreateTicketService from "../services/TicketServices/FindOrCreateTicketService";
import Contact from "../models/Contact";
import UpdateTicketService from "../services/TicketServices/UpdateTicketService";
import CompaniesSettings from "../models/CompaniesSettings";
import { verifyMessageFace, verifyMessageMedia } from "../services/FacebookServices/facebookMessageListener";
import EditWhatsAppMessage from "../services/MessageServices/EditWhatsAppMessage";
import CheckContactNumber from "../services/WbotServices/CheckNumber";
import { generateWAMessageFromContent, generateWAMessageContent, proto } from "@whiskeysockets/baileys";
import SendWhatsAppReaction from "../services/WbotServices/SendWhatsAppReaction";
import TranscribeAudioMessageService from "../services/MessageServices/TranscribeAudioMessageService";
import ShowMessageService, { GetWhatsAppFromMessage } from "../services/MessageServices/ShowMessageService";
import ClearTicketMessagesService from "../services/MessageServices/ClearTicketMessagesService";
import ResyncTicketMessagesService from "../services/MessageServices/ResyncTicketMessagesService";
import { baileysChatQueue, officialChatQueue } from "../queues";
import EnsureOfficialSessionWindow from "../services/MetaServices/EnsureOfficialSessionWindow";
import SendInteractiveMessageService from "../services/WbotServices/SendInteractiveMessageService";

type IndexQuery = {
  pageNumber: string;
  ticketTrakingId: string;
  selectedQueues?: string;
  markAsRead?: string;
};

interface TokenPayload {
  id: string;
  username: string;
  profile: string;
  companyId: number;
  iat: number;
  exp: number;
}

type MessageData = {
  body: string;
  fromMe: boolean;
  read: boolean;
  quotedMsg?: Message;
  number?: string;
  isPrivate?: string;
  isVoice?: string | boolean;
  vCard?: Contact;
};

// Função utilitária para extrair o campo body de mensagens
const extractMessageBody = (msg: any, fallback: string = "Mensagem interativa"): string => {
  if (msg.message?.interactiveMessage?.body?.text) {
    return msg.message.interactiveMessage.body.text;
  }
  if (msg.message?.listMessage?.description) {
    return msg.message.listMessage.description;
  }
  if (msg.message?.interactiveMessage?.nativeFlowMessage?.buttons[0]?.buttonParamsJson) {
    try {
      const params = JSON.parse(msg.message.interactiveMessage.nativeFlowMessage.buttons[0].buttonParamsJson);
      return params.order?.items[0]?.name || params.display_text || fallback;
    } catch {
      return fallback;
    }
  }
  return msg.message?.conversation || fallback;
};

// Função para gerar IDs únicos
const generateRandomCode = (length: number = 11): string => {
  const characters = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let code = "";
  for (let i = 0; i < length; i++) {
    const randomIndex = Math.floor(Math.random() * characters.length);
    code += characters[randomIndex];
  }
  return code;
};

// Adicionar reação
export const addReaction = async (req: Request, res: Response): Promise<Response> => {
  try {
    const { messageId } = req.params;
    const { type } = req.body;
    const { companyId, id } = req.user;

    // Validação de tenant ANTES de qualquer escrita
    const message = await Message.findOne({ where: { id: messageId, companyId } });
    if (!message) {
      throw new AppError("Mensagem não encontrada", 404);
    }

    const ticket = await Ticket.findOne({
      where: { id: message.ticketId, companyId },
      include: ["contact"]
    });
    if (!ticket) {
      throw new AppError("Ticket não encontrado", 404);
    }

    const reactionResult = await SendWhatsAppReaction({
      messageId,
      ticket,
      reactionType: type,
    });

    // CQRS: Emitir evento de update via EventBus
    const { messageEventBus } = await import("../services/MessageServices/MessageEventBus");
    messageEventBus.publishMessageUpdated(
      companyId,
      ticket.id,
      ticket.uuid,
      message.id,
      message
    );

    return res.status(200).json({
      message: "Reação adicionada com sucesso!",
      reactionResult,
    });
  } catch (error) {
    console.error("Erro ao adicionar reação:", error);
    if (error instanceof AppError) {
      return res.status(error.statusCode).json({ message: error.message });
    }
    return res.status(500).json({ message: "Erro ao adicionar reação", error: String(error) });
  }
};

// Enviar mensagem de lista
export const sendListMessage = async (req: Request, res: Response): Promise<Response> => {
  const { ticketId } = req.params;
  const { title, text, buttonText, footer, sections } = req.body;
  const { companyId } = req.user;

  try {
    // Validação de tenant ANTES de qualquer envio
    const ticket = await Ticket.findOne({ where: { id: ticketId, companyId } });
    if (!ticket) {
      throw new AppError("Ticket not found", 404);
    }

    const contact = await Contact.findByPk(ticket.contactId);
    if (!contact) {
      throw new AppError("Contact not found", 404);
    }

    const whatsapp = await Whatsapp.findOne({ where: { id: ticket.whatsappId } });
    if (!whatsapp || !whatsapp.number) {
      throw new AppError("Número de WhatsApp não encontrado", 404);
    }

    const botNumber = whatsapp.number;
    const wbot = await GetTicketWbot(ticket);
    // Validações de sections e rows para evitar payload inválido
    if (!sections || !Array.isArray(sections) || sections.length === 0) {
      throw new AppError("Sections must be a non-empty array", 400);
    }
    if (!sections.every((section: any) => Array.isArray(section.rows) && section.rows.length > 0)) {
      throw new AppError("Each section must have at least one row", 400);
    }
    const number = `${contact.number}@${ticket.isGroup ? "g.us" : "s.whatsapp.net"}`;
    const listMessage: proto.IMessage = {
      listMessage: {
        title: title || "Lista de Opções",
        description: text || "Selecione uma opção",
        buttonText: buttonText || "Selecionar",
        footerText: footer || "",
        sections: sections.map((section: any) => ({
          title: section.title || "Section",
          rows: section.rows.map((row: any) => ({
            rowId: row.id || generateRandomCode(10),
            title: row.title || "Option",
            description: row.description || "",
          })),
        })),
        listType: 1, // Single-select list
      },
    };

    // Log reduzido: não expor payload completo da mensagem
    console.debug(`Sending list message: ticketId=${ticket.id}, sections=${sections.length}`);

    const timestamp = Number(Math.round(Date.now() / 1000));
    console.debug("Timestamp:", timestamp);

    const newMsg = generateWAMessageFromContent(number, listMessage, {
      userJid: botNumber,
    });

    await wbot.relayMessage(number, newMsg.message, { messageId: newMsg.key.id! });

    const messageBody = text || title || "Lista interativa";
    const messageData = {
      wid: newMsg.key.id,
      ticketId: ticket.id,
      body: messageBody,
      fromMe: true,
      mediaType: "listMessage",
      read: true,
      ack: 1,
      remoteJid: number,
      participant: ticket.isGroup ? contact.number : "",
      dataJson: JSON.stringify(newMsg),
      ticketTrakingId: ticket.ticketTrakingId,
      companyId: ticket.companyId,
      isPrivate: false,
      isEdited: false,
      isForwarded: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    await CreateMessageService({ messageData, companyId: ticket.companyId });

    return res.status(200).json({ message: "List message sent successfully", newMsg });
  } catch (err) {
    console.error("Error sending list message:", err);
    throw new AppError(`Error sending list message: ${err.message}`, 500);
  }
};

// Enviar mensagem de cópia
export const sendCopyMessage = async (req: Request, res: Response): Promise<Response> => {
  const { ticketId } = req.params;
  const { title, description, buttonText, copyText } = req.body;
  const { companyId } = req.user;

  try {
    // Validação de tenant ANTES de qualquer envio
    const ticket = await Ticket.findOne({ where: { id: ticketId, companyId } });
    if (!ticket) {
      throw new AppError("Ticket not found", 404);
    }
    const contact = await Contact.findByPk(ticket.contactId);
    if (!contact) {
      throw new AppError("Contact not found", 404);
    }
    const whatsapp = await Whatsapp.findOne({ where: { id: ticket.whatsappId } });
    if (!whatsapp || !whatsapp.number) {
      throw new AppError("Número de WhatsApp não encontrado", 404);
    }

    const botNumber = whatsapp.number;
    const wbot = await GetTicketWbot(ticket);
    const copyMessage = {
      viewOnceMessage: {
        message: {
          interactiveMessage: {
            body: {
              text: title || "Botão copiar",
            },
            footer: {
              text: description || "Botão copiar",
            },
            nativeFlowMessage: {
              buttons: [
                {
                  name: "cta_copy",
                  buttonParamsJson: JSON.stringify({
                    display_text: buttonText || "Botão copiar",
                    copy_code: copyText || "Botão copiar",
                  }),
                },
              ],
            },
          },
        },
      },
    };

    const number = `${contact.number}@${ticket.isGroup ? "g.us" : "s.whatsapp.net"}`;
    const newMsg = generateWAMessageFromContent(number, copyMessage, { userJid: botNumber });
    await wbot.relayMessage(number, newMsg.message, { messageId: newMsg.key.id! });

    const messageBody = title || "Mensagem de cópia interativa";
    const messageData = {
      wid: newMsg.key.id,
      ticketId: ticket.id,
      body: messageBody,
      fromMe: true,
      mediaType: "viewOnceMessage",
      read: true,
      ack: 1,
      remoteJid: number,
      participant: ticket.isGroup ? contact.number : "",
      dataJson: JSON.stringify(newMsg),
      ticketTrakingId: ticket.ticketTrakingId,
      companyId: ticket.companyId,
      isPrivate: false,
      isEdited: false,
      isForwarded: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    await CreateMessageService({ messageData, companyId: ticket.companyId });

    return res.status(200).json({ message: "Copy message sent successfully", newMsg });
  } catch (error) {
    console.error("Erro ao enviar a mensagem de cópia:", error);
    throw new AppError("Error sending copy message", 500);
  }
};

// Enviar mensagem de chamada
export const sendCALLMessage = async (req: Request, res: Response): Promise<Response> => {
  const { ticketId } = req.params;
  const { title, description, buttonText, copyText } = req.body;
  const { companyId } = req.user;

  try {
    // Validação de tenant ANTES de qualquer envio
    const ticket = await Ticket.findOne({ where: { id: ticketId, companyId } });
    if (!ticket) {
      throw new AppError("Ticket not found", 404);
    }
    const contact = await Contact.findByPk(ticket.contactId);
    if (!contact) {
      throw new AppError("Contact not found", 404);
    }
    const whatsapp = await Whatsapp.findOne({ where: { id: ticket.whatsappId } });
    if (!whatsapp || !whatsapp.number) {
      throw new AppError("Número de WhatsApp não encontrado", 404);
    }

    const botNumber = whatsapp.number;
    const wbot = await GetTicketWbot(ticket);
    const callMessage = {
      viewOnceMessage: {
        message: {
          interactiveMessage: {
            body: {
              text: title || "Botão de chamada",
            },
            footer: {
              text: description || "Botão de chamada",
            },
            nativeFlowMessage: {
              buttons: [
                {
                  name: "cta_call",
                  buttonParamsJson: JSON.stringify({
                    display_text: buttonText || "Botão de chamada",
                    phone_number: copyText || "Botão de chamada",
                  }),
                },
              ],
            },
          },
        },
      },
    };

    const number = `${contact.number}@${ticket.isGroup ? "g.us" : "s.whatsapp.net"}`;
    const newMsg = generateWAMessageFromContent(number, callMessage, { userJid: botNumber });
    await wbot.relayMessage(number, newMsg.message, { messageId: newMsg.key.id! });

    const messageBody = title || "Mensagem de chamada interativa";
    const messageData = {
      wid: newMsg.key.id,
      ticketId: ticket.id,
      body: messageBody,
      fromMe: true,
      mediaType: "viewOnceMessage",
      read: true,
      ack: 1,
      remoteJid: number,
      participant: ticket.isGroup ? contact.number : "",
      dataJson: JSON.stringify(newMsg),
      ticketTrakingId: ticket.ticketTrakingId,
      companyId: ticket.companyId,
      isPrivate: false,
      isEdited: false,
      isForwarded: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    await CreateMessageService({ messageData, companyId: ticket.companyId });

    return res.status(200).json({ message: "Call message sent successfully", newMsg });
  } catch (error) {
    console.error("Erro ao enviar a mensagem de chamada:", error);
    throw new AppError("Error sending call message", 500);
  }
};

// Enviar mensagem de URL
export const sendURLMessage = async (req: Request, res: Response): Promise<Response> => {
  const { ticketId } = req.params;
  const { image, title, description, buttonText, copyText } = req.body;
  const { companyId } = req.user;

  try {
    // Validação de tenant ANTES de qualquer envio
    const ticket = await Ticket.findOne({ where: { id: ticketId, companyId } });
    if (!ticket) {
      throw new AppError("Ticket not found", 404);
    }
    const contact = await Contact.findByPk(ticket.contactId);
    if (!contact) {
      throw new AppError("Contact not found", 404);
    }
    const whatsapp = await Whatsapp.findOne({ where: { id: ticket.whatsappId } });
    if (!whatsapp || !whatsapp.number) {
      throw new AppError("Número de WhatsApp não encontrado", 404);
    }

    const botNumber = whatsapp.number;
    const wbot = await GetTicketWbot(ticket);
    let urlMessage: proto.IMessage;

    if (image) {
      if (!image.includes("base64,")) {
        throw new AppError("Invalid base64 image format", 400);
      }
      const base64Image = image.split(",")[1];
      const imageMessageContent = await generateWAMessageContent(
        {
          image: {
            url: `data:image/png;base64,${base64Image}`,
          },
        },
        { upload: wbot.waUploadToServer! }
      );

      urlMessage = {
        viewOnceMessage: {
          message: {
            interactiveMessage: {
              body: {
                text: title || "Botão URL",
              },
              footer: {
                text: description || "Botão URL",
              },
              header: {
                imageMessage: imageMessageContent.imageMessage,
                hasMediaAttachment: true,
              },
              nativeFlowMessage: {
                buttons: [
                  {
                    name: "cta_url",
                    buttonParamsJson: JSON.stringify({
                      display_text: buttonText || "Botão URL",
                      url: copyText || "https://example.com",
                    }),
                  },
                ],
              },
            },
          },
        },
      };
    } else {
      urlMessage = {
        viewOnceMessage: {
          message: {
            interactiveMessage: {
              body: {
                text: title || "Botão URL",
              },
              footer: {
                text: description || "Botão URL",
              },
              nativeFlowMessage: {
                buttons: [
                  {
                    name: "cta_url",
                    buttonParamsJson: JSON.stringify({
                      display_text: buttonText || "Botão URL",
                      url: copyText || "https://example.com",
                    }),
                  },
                ],
              },
            },
          },
        },
      };
    }

    const number = `${contact.number}@${ticket.isGroup ? "g.us" : "s.whatsapp.net"}`;
    const newMsg = generateWAMessageFromContent(number, urlMessage, { userJid: botNumber });
    await wbot.relayMessage(number, newMsg.message, { messageId: newMsg.key.id! });

    const messageBody = title || "Mensagem URL interativa";
    const messageData = {
      wid: newMsg.key.id,
      ticketId: ticket.id,
      body: messageBody,
      fromMe: true,
      mediaType: "viewOnceMessage",
      read: true,
      ack: 1,
      remoteJid: number,
      participant: ticket.isGroup ? contact.number : "",
      dataJson: JSON.stringify(newMsg),
      ticketTrakingId: ticket.ticketTrakingId,
      companyId: ticket.companyId,
      isPrivate: false,
      isEdited: false,
      isForwarded: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    await CreateMessageService({ messageData, companyId: ticket.companyId });

    return res.status(200).json({ message: "URL message sent successfully", newMsg });
  } catch (error) {
    console.error("Erro ao enviar a mensagem URL:", error);
    throw new AppError("Error sending URL message", 500);
  }
};

// Enviar mensagem PIX
export const sendPIXMessage = async (req: Request, res: Response): Promise<Response> => {
  const { ticketId } = req.params;
  const {
    title,
    description,
    copyButtonText,
    sendKey,
  }: {
    title: string;
    description?: string;
    copyButtonText?: string;
    sendKey: string;
  } = req.body;
  const { companyId } = req.user;

  try {
    // Validação de tenant ANTES de qualquer envio
    const ticket = await Ticket.findOne({ where: { id: ticketId, companyId } });
    if (!ticket) {
      throw new AppError("Ticket not found", 404);
    }

    const contact = await Contact.findByPk(ticket.contactId);
    if (!contact) {
      throw new AppError("Contact not found", 404);
    }

    const whatsapp = await Whatsapp.findOne({ where: { id: ticket.whatsappId } });
    if (!whatsapp || !whatsapp.number) {
      throw new AppError("Número de WhatsApp não encontrado", 404);
    }

    const validatePixKey = (key: string): boolean => {
      return (
        /^\+55\d{10,11}$/.test(key) || // PHONE
        /^\d{11}$/.test(key) || // CPF
        /^\d{14}$/.test(key) || // CNPJ
        /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(key) || // EMAIL
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(key) // EVP
      );
    };

    if (!validatePixKey(sendKey)) {
      throw new AppError("Invalid PIX key format", 400);
    }

    const number = `${contact.number}@${ticket.isGroup ? "g.us" : "s.whatsapp.net"}`;
    const botNumber = whatsapp.number;
    const wbot = await GetTicketWbot(ticket);

    const interactiveMsg = {
      viewOnceMessage: {
        message: {
          interactiveMessage: {
            body: {
              text: title || "Copiar Chave PIX",
            },
            footer: {
              text: description || "Clique para copiar a chave PIX",
            },
            nativeFlowMessage: {
              buttons: [
                {
                  name: "cta_copy",
                  buttonParamsJson: JSON.stringify({
                    display_text: copyButtonText || "Copiar Chave PIX",
                    copy_code: sendKey,
                  }),
                },
              ],
            },
          },
        },
      },
    };

    const newMsg = generateWAMessageFromContent(number, interactiveMsg, { userJid: botNumber });
    await wbot.relayMessage(number, newMsg.message, { messageId: newMsg.key.id! });

    const messageBody = title || "Mensagem PIX interativa";
    const messageData = {
      wid: newMsg.key.id,
      ticketId: ticket.id,
      body: messageBody,
      fromMe: true,
      mediaType: "viewOnceMessage",
      read: true,
      ack: 1,
      remoteJid: number,
      participant: ticket.isGroup ? contact.number : "",
      dataJson: JSON.stringify(newMsg),
      ticketTrakingId: ticket.ticketTrakingId,
      companyId: ticket.companyId,
      isPrivate: false,
      isEdited: false,
      isForwarded: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    await CreateMessageService({ messageData, companyId: ticket.companyId });

    return res.status(200).json({ message: "Mensagem enviada com sucesso", newMsg });
  } catch (error) {
    console.error("Erro ao enviar a mensagem PIX:", error);
    if (error instanceof AppError) {
      return res.status(error.statusCode).json({ message: error.message });
    }
    return res.status(500).json({ message: "Erro interno ao enviar a mensagem PIX", error: String(error) });
  }
};

// Enviar mensagem interativa (API Oficial / WABA)
const interactiveMessageSchema = Yup.object().shape({
  type: Yup.string()
    .oneOf(["buttons", "list", "cta_url", "pix"])
    .required("Tipo de mensagem interativa obrigatório"),
  body: Yup.string().required("Texto da mensagem obrigatório").max(1024),
  footer: Yup.string().max(60),
  header: Yup.string().max(60),
  buttons: Yup.array()
    .of(
      Yup.object().shape({
        title: Yup.string().required("Texto do botão obrigatório").max(20)
      })
    )
    .max(3)
    .when("type", {
      is: "buttons",
      then: schema => schema.min(1, "Informe ao menos 1 botão").required()
    }),
  listButtonText: Yup.string().max(20),
  sections: Yup.array()
    .of(
      Yup.object().shape({
        title: Yup.string().max(24),
        rows: Yup.array()
          .of(
            Yup.object().shape({
              title: Yup.string().required("Texto do item obrigatório").max(24),
              description: Yup.string().max(72)
            })
          )
          .min(1, "Cada seção requer ao menos 1 item")
          .max(10)
          .required()
      })
    )
    .min(1)
    .max(10)
    .when("type", {
      is: "list",
      then: schema => schema.required("Seções são obrigatórias para lista")
    }),
  urlButton: Yup.object()
    .shape({
      displayText: Yup.string().required("Texto do botão obrigatório").max(20),
      url: Yup.string().required("URL obrigatória").max(2000)
    })
    .when("type", {
      is: "cta_url",
      then: schema => schema.required("Botão de URL obrigatório")
    }),
  pixKey: Yup.string()
    .max(200)
    .when("type", {
      is: "pix",
      then: schema => schema.required("Chave PIX obrigatória")
    })
});

export const sendInteractiveMessage = async (req: Request, res: Response): Promise<Response> => {
  const { ticketId } = req.params;
  const { companyId } = req.user;

  // Validação de tenant ANTES de qualquer envio
  const ticket = await Ticket.findOne({ where: { id: ticketId, companyId } });
  if (!ticket) {
    throw new AppError("Ticket not found", 404);
  }

  try {
    await interactiveMessageSchema.validate(req.body, { abortEarly: false });
  } catch (err) {
    if (err instanceof Yup.ValidationError) {
      throw new AppError(err.errors.join("; "), 400);
    }
    throw err;
  }

  const sentMessage = await SendInteractiveMessageService({
    ticket,
    type: req.body.type,
    body: req.body.body,
    footer: req.body.footer,
    header: req.body.header,
    buttons: req.body.buttons,
    listButtonText: req.body.listButtonText,
    sections: req.body.sections,
    urlButton: req.body.urlButton,
    pixKey: req.body.pixKey
  });

  return res.status(200).json({
    message: "Interactive message sent successfully",
    wid: sentMessage.id
  });
};

// Transcrição de áudio

export const transcribeAudioMessage = async (req: Request, res: Response): Promise<Response> => {
  const { fileName } = req.params;
  const { ticketId } = req.query;
  const { companyId } = req.user;

  try {
    const transcribeService = new TranscribeAudioMessageService();
    const transcribedText = await transcribeService.execute(fileName, companyId, ticketId ? Number(ticketId) : undefined);

    if ('error' in transcribedText) {
      return res.status(400).json({ error: transcribedText.error });
    }

    // Persistir em Message quando possível (para reabrir ticket e manter transcrição)
    try {
      const decoded = (() => {
        try {
          return decodeURIComponent(fileName);
        } catch {
          return fileName;
        }
      })();
      const safeRel = decoded
        .split("?")[0]
        .split("#")[0]
        .replace(/\\/g, "/")
        .replace(/^\/+/, "");
      const baseName = safeRel.split("/").pop() || "";
      const ticketIdNum = ticketId ? Number(ticketId) : undefined;

      let msg: Message | null = null;

      if (ticketIdNum && !Number.isNaN(ticketIdNum)) {
        msg = await Message.findOne({
          where: {
            companyId,
            ticketId: ticketIdNum,
            mediaType: "audio",
            [Op.or]: [
              { mediaUrl: safeRel },
              { mediaUrl: baseName },
              { mediaUrl: { [Op.like]: `%/${baseName}` } }
            ]
          },
          order: [["id", "DESC"]]
        });
      }

      if (!msg) {
        msg = await Message.findOne({
          where: {
            companyId,
            mediaType: "audio",
            [Op.or]: [
              { mediaUrl: safeRel },
              { mediaUrl: baseName },
              { mediaUrl: { [Op.like]: `%/${baseName}` } }
            ]
          },
          order: [["id", "DESC"]]
        });
      }

      if (msg) {
        await msg.update({ audioTranscription: transcribedText.transcribedText });

        // CQRS: Emite update em realtime via EventBus
        const { messageEventBus } = await import("../services/MessageServices/MessageEventBus");
        messageEventBus.publishMessageUpdated(
          companyId,
          msg.ticketId,
          msg.ticket.uuid,
          msg.id,
          msg
        );
      }
    } catch (persistErr) {
      console.warn("[STT] Falha ao persistir transcrição no banco", persistErr);
    }

    return res.json({ transcribedText });
  } catch (error) {
    console.error(`Erro ao transcrever a mensagem de áudio: ${error}`);
    return res.status(500).json({ error: "Erro ao transcrever a mensagem de áudio." });
  }
};

// Listar mensagens
export const index = async (req: Request, res: Response): Promise<Response> => {
  const { ticketId } = req.params;
  const {
    pageNumber,
    selectedQueues: queueIdsStringified,
    markAsRead
  } = req.query as IndexQuery;
  const { companyId } = req.user;
  let queues: number[] = [];

  const user = await User.findByPk(req.user.id, {
    include: [{ model: Queue, as: "queues" }],
  });

  if (queueIdsStringified) {
    queues = JSON.parse(queueIdsStringified);
  } else {
    user!.queues.forEach((queue) => {
      queues.push(queue.id);
    });
  }

  const { count, messages, ticket, hasMore } = await ListMessagesService({
    pageNumber,
    ticketId,
    companyId,
    queues,
    user: user!,
  });

  const shouldMarkAsRead = markAsRead !== "false";

  // Qualquer canal com conexão marca leitura ao abrir (whatsapp, facebook,
  // instagram, webchat) — antes só whatsapp, deixando notificações presas.
  if (shouldMarkAsRead && ticket.whatsappId) {
    await SetTicketMessagesAsRead(ticket);
  }

  // Adicionar mediaFileSize em mensagens de documento/application
  const messagesWithSize = messages.map(msg => {
    const plain = (msg as any).toJSON ? (msg as any).toJSON() : { ...msg };
    if (plain.mediaType === "application" || plain.mediaType === "document") {
      plain.mediaFileSize = (msg as any).mediaFileSize ?? null;
    }
    return plain;
  });

  return res.json({ count, messages: messagesWithSize, ticket, hasMore });
};

// Função para obter nome e extensão do arquivo
function obterNomeEExtensaoDoArquivo(url: string): string {
  const urlObj = new URL(url);
  const pathname = urlObj.pathname;
  const filename = pathname.split("/").pop() || "";
  const parts = filename.split(".");

  const nomeDoArquivo = parts[0];
  const extensao = parts[1] || "";

  return `${nomeDoArquivo}.${extensao}`;
}

export const store = async (req: Request, res: Response): Promise<Response> => {
  const { ticketId } = req.params;
  const { body, quotedMsg, vCard, isPrivate = "false", isVoice = "false" }: MessageData = req.body;
  
  // Log para verificar se quotedMsg está chegando do frontend
  logger.info(`[MessageController.store] quotedMsg recebido: ${quotedMsg ? `id=${quotedMsg.id}, wid=${quotedMsg.wid}` : 'NULL'}`);
  
  const medias = req.files as Express.Multer.File[];
  const { companyId } = req.user;

  let ticket;
  try {
    ticket = await ShowTicketService(ticketId, companyId);
  } catch (e: any) {
    return res.status(404).json({ error: "Ticket não encontrado" });
  }

  if (ticket.channel === "whatsapp" && !ticket.whatsappId) {
    const fallbackTicket = await Ticket.findOne({
      where: {
        companyId,
        contactId: ticket.contactId,
        channel: "whatsapp",
        whatsappId: { [Op.ne]: null },
        status: { [Op.in]: ["open", "pending", "bot", "group"] }
      },
      order: [["updatedAt", "DESC"]],
      attributes: ["id", "whatsappId"]
    });

    if (fallbackTicket?.whatsappId) {
      await ticket.update({ whatsappId: fallbackTicket.whatsappId });
      ticket.whatsappId = fallbackTicket.whatsappId;
    }
  }

  const requestUser = await User.findByPk(req.user.id);
  if (requestUser) {
    // Mesmo bypass de ListTicketsService: super, admin ou quem tem
    // "all-connections.view" não fica restrito a allowedConnectionIds.
    const hasAllConnectionsPermission =
      requestUser.permissions?.includes("all-connections.view") ||
      requestUser.super === true ||
      requestUser.profile === "admin";
    if (!hasAllConnectionsPermission) {
      const allowedIds = requestUser.allowedConnectionIds || [];
      // Se a lista estiver vazia ou o ID não estiver nela, bloqueia
      if (!allowedIds.includes(ticket.whatsappId)) {
        throw new AppError("ERR_NO_PERMISSION_CONNECTION", 403);
      }
    }
  }

  // Trava canônica: não envia mensagem em ticket de outro atendente
  // (checava conexão, mas não dono). Fail-closed se o usuário não resolve.
  await assertTicketVisibility(ticket, requestUser, companyId);

  if (ticket.whatsappId) {
    await SetTicketMessagesAsRead(ticket);
  }

  try {
    if (medias) {
      
      await Promise.all(
        medias.map(async (media: Express.Multer.File, index) => {
          if (ticket.channel === "whatsapp") {
            await SendWhatsAppMediaUnified({
              media,
              ticket,
              body: Array.isArray(body) ? body[index] : body,
              isPrivate: isPrivate === "true",
              isForwarded: false,
              quotedMsg: quotedMsg || undefined,
              isVoice: isVoice === "true" || isVoice === true
            });
          }

          if (["facebook", "instagram"].includes(ticket.channel)) {
            try {
              const sentMedia = await sendFacebookMessageMedia({
                media,
                ticket,
                body: Array.isArray(body) ? body[index] : body,
              });

              if (ticket.channel === "facebook") {
                await verifyMessageMedia(sentMedia, ticket, ticket.contact, true);
              }
            } catch (error) {
              console.error("Erro ao enviar mídia para Facebook/Instagram:", error);
            }
          }

          // Não remover o arquivo após envio: ele é servido em /public/company<id>/... para exibição no frontend
          // const filePath = path.resolve("public", `company${companyId}`, media.filename);
          // if (fs.existsSync(filePath) && isPrivate === "false") {
          //   fs.unlinkSync(filePath);
          // }
        })
      );
    } else {
      // Se não há conteúdo para enviar, apenas retorna sucesso (ex: marcar como lido)
      if (!body && !vCard) {
        return res.json({ message: "ok" });
      }

      if (ticket.channel === "whatsapp" && isPrivate === "false") {
        if (!ticket.whatsappId) {
          throw new AppError("ERR_NO_WHATSAPP_CONNECTION_FOR_TICKET", 400);
        }

        // Buscar tipo de conexão para rotear para fila correta
        const whatsappConnection = await Whatsapp.findByPk(ticket.whatsappId, {
          attributes: ["id", "channelType"]
        });
        
        const channelType = whatsappConnection?.channelType || "baileys";
        const isOfficial = channelType === "official";
        if (isOfficial) {
          await EnsureOfficialSessionWindow(ticket);
        }
        
        // Esta rota sempre envia de um ticket; campanhas usam seus próprios jobs.
        const targetQueue = isOfficial ? officialChatQueue : baileysChatQueue;
        
        await targetQueue.add(
          "SendMessage",
          {
            ticketId: ticket.id,
            whatsappId: ticket.whatsappId,
            data: {
              number: ticket.contact.number,
              body: typeof body === 'object' ? JSON.stringify(body) : (body || ""),
              quotedMsg: quotedMsg || undefined,
              vCard: vCard || undefined,
              companyId: ticket.companyId
            }
          },
          {
            priority: 1, // Alta prioridade para mensagens do usuário
            removeOnComplete: true,
            removeOnFail: false
          }
        );
      } else if (ticket.channel === "whatsapp" && isPrivate === "true") {
        const messageData = {
          wid: `PVT${ticket.updatedAt.toString().replace(" ", "")}`,
          ticketId: ticket.id,
          contactId: ticket.contactId, // SEMPRE usar contactId do ticket (nunca undefined)
          body,
          fromMe: true,
          mediaType: !isNil(vCard) ? "contactMessage" : "extendedTextMessage",
          read: true,
          quotedMsgId: null,
          ack: 2,
          remoteJid: ticket.contact?.remoteJid,
          participant: null,
          dataJson: null,
          ticketTrakingId: null,
          isPrivate: isPrivate === "true",
          companyId: ticket.companyId,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        await CreateMessageService({ messageData, companyId: ticket.companyId });
      } else if (["facebook", "instagram"].includes(ticket.channel)) {
        const sendText = await sendFaceMessage({ body, ticket, quotedMsg });

        if (ticket.channel === "facebook") {
          await verifyMessageFace(sendText, body, ticket, ticket.contact, true);
        }
      } else if (ticket.channel === "webchat") {
        // Webchat não tem push externo: o visitante recebe a resposta via poll
        // em GET /public/webchat/:token/messages. Basta persistir a mensagem
        // (ack=2 = entregue; leitura real não é rastreada no canal webchat).
        const messageData = {
          wid: `wc_out_${ticket.id}_${Date.now()}_${Math.random()
            .toString(36)
            .slice(2, 8)}`,
          ticketId: ticket.id,
          contactId: ticket.contactId,
          body,
          fromMe: true,
          mediaType: "extendedTextMessage",
          read: true,
          quotedMsgId: quotedMsg?.id || null,
          ack: 2,
          isPrivate: isPrivate === "true",
          channel: "webchat"
        };
        await CreateMessageService({ messageData, companyId: ticket.companyId });
      } else if (ticket.channel === "telegram") {
        if (isPrivate === "true") {
          // Nota interna: não sai no Telegram — só persiste no histórico
          const messageData = {
            wid: `tg_pvt_${ticket.id}_${Date.now()}`,
            ticketId: ticket.id,
            contactId: ticket.contactId,
            body,
            fromMe: true,
            mediaType: "extendedTextMessage",
            read: true,
            quotedMsgId: quotedMsg?.id || null,
            ack: 2,
            isPrivate: true,
            channel: "telegram"
          };
          await CreateMessageService({ messageData, companyId: ticket.companyId });
        } else {
          // Canal Telegram: push real via Bot API (sendMessage). O chat_id é
          // derivado do contato (number sintético tg_<wappId>_<chatId> ou
          // remoteJid). ack=2: não há leitura rastreada no canal.
          const sent = await sendTelegramMessage({ body, ticket, quotedMsg });
          const messageData = {
            wid: `tg_out_${sent?.message_id ?? `${ticket.id}_${Date.now()}`}`,
            ticketId: ticket.id,
            contactId: ticket.contactId,
            body,
            fromMe: true,
            mediaType: "extendedTextMessage",
            read: true,
            quotedMsgId: quotedMsg?.id || null,
            ack: 2,
            isPrivate: false,
            channel: "telegram"
          };
          await CreateMessageService({ messageData, companyId: ticket.companyId });
        }
      }
    }
    return res.status(200).json({ message: "Mensagem enviada com sucesso" });
  } catch (error: any) {
    // Log reduzido: apenas mensagem e status, sem corpo/payload da requisição
    console.error(`Erro ao armazenar mensagem: ${error.message} (status=${error.statusCode || error.code || "n/a"})`);
    
    return res.status(error.statusCode || 400).json({ 
      error: error.message,
      code: error.code || "UNKNOWN_ERROR"
    });
  }
};

// Encaminhar mensagem
export const forwardMessage = async (req: Request, res: Response): Promise<Response> => {
  const { quotedMsg, signMessage, messageId: sourceMessageId, contactId } = req.body;
  const { id: userId, companyId } = req.user;
  const requestUser = await User.findByPk(userId);

  if (!sourceMessageId || !contactId) {
    return res.status(400).json({ message: "MessageId or ContactId not found" });
  }

  const message = await ShowMessageService(sourceMessageId, companyId);
  const contact = await ShowContactService(contactId, companyId);

  if (!message) {
    return res.status(404).json({ message: "Message not found" });
  }

  if (!contact) {
    return res.status(404).json({ message: "Contact not found" });
  }

  const settings = await CompaniesSettings.findOne({ where: { companyId } });
  const ticket = await ShowTicketService(message.ticketId, message.companyId);
  const mutex = new Mutex();
  
  // Log para verificar se quotedMsg está chegando
  logger.info(`[MessageController] quotedMsg recebido: ${quotedMsg ? `id=${quotedMsg.id}, wid=${quotedMsg.wid}` : 'NULL'}`);

  const createTicket = await mutex.runExclusive(async () => {
    return FindOrCreateTicketService(
      contact,
      ticket?.whatsapp,
      0,
      ticket.companyId,
      ticket.queueId,
      requestUser!.id,
      contact.isGroup ? contact : null,
      "whatsapp",
      null,
      true,
      settings,
      false,
      false,
      true
    );
  });

  const ticketData = isNil(createTicket?.queueId)
    ? {
      status: createTicket.isGroup ? "group" : "open",
      userId: requestUser!.id,
      queueId: ticket.queueId,
    }
    : {
      status: createTicket.isGroup ? "group" : "open",
      userId: requestUser!.id,
    };

  await UpdateTicketService({
    ticketData,
    ticketId: createTicket.id,
    companyId: createTicket.companyId,
  });

  let body = message.body;

  if (message.mediaType === "conversation" || message.mediaType === "extendedTextMessage") {
    await SendWhatsAppMessage({
      body,
      ticket: createTicket,
      quotedMsg,
      isForwarded: !message.fromMe
    });
  } else {
    const mediaUrl = message.mediaUrl.replace(`:${process.env.PORT}`, "");
    const fileName = obterNomeEExtensaoDoArquivo(mediaUrl);

    if (body === fileName) {
      body = "";
    }

    const publicFolder = path.resolve(__dirname, "..", "..", "public");
    const publicPrefix = `/public/company${createTicket.companyId}/`;
    const relativePath = mediaUrl.includes(publicPrefix)
      ? mediaUrl.split(publicPrefix)[1]
      : fileName;
    const companyFolder = path.resolve(publicFolder, `company${createTicket.companyId}`);
    const filePath = path.resolve(companyFolder, relativePath);

    // Segurança: impede path traversal para fora da pasta da empresa
    if (!filePath.startsWith(companyFolder + path.sep)) {
      return res.status(400).json({ message: "Mídia inválida para encaminhamento" });
    }

    const mediaSrc = {
      fieldname: "medias",
      originalname: fileName,
      encoding: "7bit",
      mimetype: message.mediaType,
      filename: fileName,
      path: filePath
    } as Express.Multer.File;

    await SendWhatsAppMediaUnified({
      media: mediaSrc,
      ticket: createTicket,
      body,
      isForwarded: !message.fromMe
    });
  }

  await createTicket.update({ lastMessage: body || "[Mídia]" });

  return res.status(200).json({ message: "Mensagem encaminhada com sucesso" });
};

/**
 * Encaminhar mensagem para número externo (que pode não estar no CRM)
 * Cria contato se não existir e encaminha a mensagem
 */
export const forwardToExternalNumber = async (req: Request, res: Response): Promise<Response> => {
  const { messageId: sourceMessageId, number, whatsappId } = req.body;
  const { id: userId, companyId } = req.user;

  if (!sourceMessageId || !number) {
    return res.status(400).json({ error: "messageId e number são obrigatórios" });
  }

  try {
    const requestUser = await User.findByPk(userId);
    const message = await ShowMessageService(sourceMessageId, companyId);

    if (!message) {
      return res.status(404).json({ error: "Mensagem não encontrada" });
    }

    const cleanNumber = number.replace(/\D/g, "");

    if (cleanNumber.length < 10 || cleanNumber.length > 15) {
      return res.status(400).json({ error: "Número inválido. Use formato: 5511999999999" });
    }

    const [contact] = await Contact.findOrCreate({
      where: {
        number: cleanNumber,
        companyId
      },
      defaults: {
        name: `+${cleanNumber}`,
        number: cleanNumber,
        companyId,
        email: "",
        profilePicUrl: ""
      }
    });

    let whatsapp: Whatsapp;
    if (whatsappId) {
      // Validação de tenant: conexão deve pertencer à empresa do usuário
      whatsapp = await Whatsapp.findOne({ where: { id: whatsappId, companyId } });
    } else {
      const originalTicket = await ShowTicketService(message.ticketId, companyId);
      whatsapp = await Whatsapp.findOne({ where: { id: originalTicket.whatsappId, companyId } });
    }

    if (!whatsapp) {
      return res.status(404).json({ error: "Conexão WhatsApp não encontrada" });
    }

    const settings = await CompaniesSettings.findOne({ where: { companyId } });
    const mutex = new Mutex();

    const ticket = await mutex.runExclusive(async () => {
      return FindOrCreateTicketService(
        contact,
        whatsapp,
        0,
        companyId,
        null,
        requestUser!.id,
        null,
        "whatsapp",
        null,
        true,
        settings,
        false,
        false,
        true
      );
    });

    await UpdateTicketService({
      ticketData: {
        status: "open",
        userId: requestUser!.id
      },
      ticketId: ticket.id,
      companyId
    });

    let body = message.body;

    if (message.mediaType === "conversation" || message.mediaType === "extendedTextMessage") {
      await SendWhatsAppMessage({
        body,
        ticket,
        quotedMsg: null,
        isForwarded: true
      });
    } else if (message.mediaUrl) {
      const publicFolder = path.resolve(__dirname, "..", "..", "public");
      const fileName = message.mediaUrl.split("/").pop() || "arquivo";

      let relativePath = message.mediaUrl;
      if (message.mediaUrl.includes("/public/")) {
        relativePath = message.mediaUrl.split("/public/")[1];
      } else if (message.mediaUrl.startsWith("/")) {
        relativePath = message.mediaUrl.substring(1);
      }

      const companyFolder = path.resolve(publicFolder, `company${companyId}`);
      const filePath = path.resolve(publicFolder, relativePath);

      // Segurança: impede path traversal para fora da pasta da empresa
      if (!filePath.startsWith(companyFolder + path.sep)) {
        return res.status(400).json({ error: "Mídia inválida para encaminhamento" });
      }

      if (fs.existsSync(filePath)) {
        const mediaSrc = {
          fieldname: "medias",
          originalname: fileName,
          encoding: "7bit",
          mimetype: message.mediaType || "application/octet-stream",
          filename: fileName,
          path: filePath
        } as Express.Multer.File;

        await SendWhatsAppMediaUnified({
          media: mediaSrc,
          ticket,
          body: body !== fileName ? body : "",
          isForwarded: true
        });
      } else {
        await SendWhatsAppMessage({
          body: body || "[Mídia não disponível]",
          ticket,
          quotedMsg: null,
          isForwarded: true
        });
      }
    } else {
      await SendWhatsAppMessage({
        body,
        ticket,
        quotedMsg: null,
        isForwarded: true
      });
    }

    await ticket.update({ lastMessage: body || "[Mídia]" });

    return res.status(200).json({
      message: "Mensagem encaminhada com sucesso",
      ticketId: ticket.id,
      contactId: contact.id
    });
  } catch (error: any) {
    console.error("[forwardToExternalNumber] Erro:", error);
    return res.status(500).json({ error: error.message || "Erro ao encaminhar mensagem" });
  }
};

// Remover mensagem
export const remove = async (req: Request, res: Response): Promise<Response> => {
  const { messageId } = req.params;
  const { companyId } = req.user;

  try {
    // Buscar mensagem validando tenant (companyId) antes de qualquer escrita
    const message = await Message.findOne({
      where: { id: messageId, companyId },
      include: [
        {
          model: Ticket,
          as: "ticket",
          include: ["contact"]
        }
      ]
    });

    if (!message) {
      return res.status(404).json({ error: "Mensagem não encontrada" });
    }

    // Usar serviço unificado que suporta API Oficial
    await DeleteWhatsAppMessageUnified({ 
      messageId, 
      ticket: message.ticket 
    });

    const ticket = message.ticket;
    if (!ticket) {
      return res.status(404).json({ error: "Ticket não encontrado" });
    }

    // Trava canônica de visibilidade (dono/gerenciado/carteira/conexão/ghost)
    const requestingUser = await User.findByPk(req.user.id);
    try {
      await assertTicketVisibility(ticket, requestingUser, companyId);
    } catch {
      return res.status(403).json({ error: "FORBIDDEN_TICKET_ACCESS" });
    }

    // Emitir evento de mensagem deletada para atualizar frontend
    const { messageEventBus } = await import("../services/MessageServices/MessageEventBus");
    await messageEventBus.publishMessageDeleted(
      companyId,
      message.ticketId,
      ticket.uuid,
      message.id
    );

    return res.status(200).json({ message: "Mensagem removida com sucesso" });
  } catch (error: any) {
    console.error("[remove] Erro ao remover mensagem:", error);
    if (error instanceof AppError) {
      return res.status(error.statusCode).json({ error: error.message });
    }
    return res.status(500).json({ error: "Erro ao remover mensagem" });
  }
};

// Contar mensagens
export const allMe = async (req: Request, res: Response): Promise<Response> => {
  const dateStart: any = req.query.dateStart;
  const dateEnd: any = req.query.dateEnd;
  const fromMe: any = req.query.fromMe;
  const { companyId } = req.user;

  const { count } = await ListMessagesServiceAll({
    companyId,
    fromMe,
    dateStart,
    dateEnd,
  });

  return res.json({ count });
};

// Editar mensagem
export const edit = async (req: Request, res: Response): Promise<Response> => {
  const { messageId } = req.params;
  const { companyId } = req.user;
  const { body }: MessageData = req.body;

  try {
    const { ticket, message } = await EditWhatsAppMessage({ messageId, body, companyId });

    if (!ticket || !ticket.uuid) {
      return res.status(400).json({ error: "Ticket inválido ou sem UUID" });
    }

    const { messageEventBus: msgBus } = await import("../services/MessageServices/MessageEventBus");
    const { ticketEventBus: tktBus } = await import("../services/TicketServices/TicketEventBus");
    msgBus.publishMessageUpdated(companyId, ticket.id, ticket.uuid, message.id, message);
    tktBus.publishTicketUpdated(companyId, ticket.id, ticket.uuid, ticket);

    return res.status(200).json({ message: "Mensagem editada com sucesso" });
  } catch (error: any) {
    console.error("Erro ao editar mensagem:", error);
    if (error instanceof AppError) {
      return res.status(error.statusCode).json({ error: error.message });
    }
    return res.status(500).json({ error: "Erro ao editar mensagem" });
  }
};

// Enviar mensagem em fluxo
export const sendMessageFlow = async (
  whatsappId: number,
  body: any,
  req: Request,
  files?: Express.Multer.File[]
): Promise<string> => {
  const messageData = body;
  const medias = files;

  try {
    const whatsapp = await Whatsapp.findByPk(whatsappId);
    if (!whatsapp) {
      throw new AppError("Não foi possível realizar a operação", 404);
    }

    if (messageData.number === undefined) {
      throw new AppError("O número é obrigatório", 400);
    }

    const numberToTest = messageData.number;
    const bodyText = messageData.body;
    const companyId = messageData.companyId;

    const CheckValidNumber = await CheckContactNumber(numberToTest, companyId);
    const number = CheckValidNumber.replace(/\D/g, "");

    if (medias) {
      await Promise.all(
        medias.map(async (media: Express.Multer.File) => {
          await req.app.get("queues").messageQueue.add(
            "SendMessage",
            {
              whatsappId,
              data: {
                number,
                body: media.originalname,
                mediaPath: media.path,
              },
            },
            { removeOnComplete: true, attempts: 3 }
          );
        })
      );
    } else {
      await req.app.get("queues").messageQueue.add(
        "SendMessage",
        {
          whatsappId,
          data: {
            number,
            body: bodyText,
          },
        },
        { removeOnComplete: false, attempts: 3 }
      );
    }

    return "Mensagem enviada";
  } catch (err) {
    console.error("Erro ao enviar mensagem no fluxo:", err);
    if (err instanceof AppError) {
      throw err;
    }
    throw new AppError("Não foi possível enviar a mensagem, tente novamente em alguns instantes", 500);
  }
};

// Sincronização manual de histórico de mensagens
// Enfileira na ImportHistoryQueue (dedup por jobId import-${ticketId}) em vez de
// rodar o import síncrono — o progresso chega via socket importHistory-${ticketId}.
export const syncMessages = async (req: Request, res: Response): Promise<Response> => {
  const { ticketId } = req.params;
  const { companyId } = req.user;

  try {
    // Validação de tenant ANTES de iniciar a sincronização
    const ticket = await Ticket.findOne({ where: { id: ticketId, companyId } });
    if (!ticket) {
      return res.status(404).json({ success: false, error: "Ticket não encontrado" });
    }

    const { queueImportHistory } = require("../services/MessageServices/ImportHistoryQueue");

    const jobId = await queueImportHistory({
      ticketId: Number(ticketId),
      companyId,
      periodMonths: 0,
      downloadMedia: false,
      requestedBy: "manual_import"
    });

    return res.status(200).json({
      success: true,
      started: true,
      jobId,
      message: "Sincronização iniciada"
    });
  } catch (error: any) {
    console.error("[syncMessages] Erro:", error);
    return res.status(500).json({
      success: false,
      error: error.message || "Erro ao sincronizar mensagens"
    });
  }
};

/**
 * Importar histórico de mensagens do contato
 * POST /messages/:ticketId/import-history
 * Body: { periodMonths: 0 | 1 | 3 | 6 }
 */
export const importHistory = async (req: Request, res: Response): Promise<Response> => {
  const { ticketId } = req.params;
  const { periodMonths = 0, downloadMedia = false } = req.body;
  const { companyId } = req.user;

  // Validar período
  const validPeriods = [0, 1, 3, 6];
  if (!validPeriods.includes(Number(periodMonths))) {
    return res.status(400).json({
      success: false,
      error: "Período inválido. Use 0 (completo), 1, 3 ou 6 meses."
    });
  }

  try {
    // Validação de tenant ANTES de enfileirar a importação
    const ticket = await Ticket.findOne({ where: { id: ticketId, companyId } });
    if (!ticket) {
      return res.status(404).json({ success: false, error: "Ticket não encontrado" });
    }

    // Adicionar à queue assíncrona (não bloqueia request)
    const { queueImportHistory } = require("../services/MessageServices/ImportHistoryQueue");
    
    const jobId = await queueImportHistory({
      ticketId: Number(ticketId),
      companyId,
      periodMonths: Number(periodMonths),
      downloadMedia: Boolean(downloadMedia),
      requestedBy: "manual_import"
    });

    return res.status(200).json({
      started: true,
      jobId,
      message: `Importação iniciada para ticket ${ticketId}, período: ${periodMonths === 0 ? 'completo' : periodMonths + ' meses'}`,
      downloadMedia
    });
  } catch (err: any) {
    console.error("[importHistory] error:", err);
    return res.status(500).json({
      success: false,
      error: err.message || "Erro ao iniciar importação"
    });
  }
};

/**
 * Buscar mensagens dentro de uma conversa por texto
 * GET /messages/:ticketId/search?query=texto
 */
export const searchMessages = async (req: Request, res: Response): Promise<Response> => {
  const { ticketId } = req.params;
  const { query, pageNumber = "1" } = req.query as { query: string; pageNumber?: string };
  const { companyId } = req.user;

  if (!query || query.trim().length < 2) {
    return res.status(400).json({ error: "Busca deve ter ao menos 2 caracteres" });
  }

  try {
    const ticket = await Ticket.findOne({
      where: { id: ticketId, companyId }
    });

    if (!ticket) {
      return res.status(404).json({ error: "Ticket não encontrado" });
    }

    // Trava canônica de visibilidade (dono/gerenciado/carteira/conexão/ghost)
    const requestingUser = await User.findByPk(req.user.id);
    try {
      await assertTicketVisibility(ticket, requestingUser, companyId);
    } catch {
      return res.status(403).json({ error: "FORBIDDEN_TICKET_ACCESS" });
    }

    // Buscar todos os tickets do mesmo contato/conexão para histórico completo
    const relatedTickets = await Ticket.findAll({
      where: {
        companyId,
        contactId: ticket.contactId,
        whatsappId: ticket.whatsappId,
        isGroup: ticket.isGroup
      },
      attributes: ["id"]
    });

    const ticketIds = relatedTickets.map(t => t.id);

    const limit = 20;
    const offset = limit * (Number(pageNumber) - 1);

    const { count, rows: messages } = await Message.findAndCountAll({
      where: {
        ticketId: { [Op.in]: ticketIds },
        companyId,
        body: { [Op.iLike]: `%${query.trim()}%` },
        isDeleted: false
      },
      attributes: ["id", "fromMe", "body", "createdAt", "ticketId", "mediaType", "participant", "senderName", "contactId"],
      include: [
        {
          model: Contact,
          as: "contact",
          attributes: ["id", "name", "profilePicUrl"]
        }
      ],
      limit,
      offset,
      order: [["createdAt", "DESC"]]
    });

    const hasMore = count > offset + messages.length;

    return res.json({
      messages,
      count,
      hasMore
    });
  } catch (error: any) {
    console.error("[searchMessages] Erro:", error);
    return res.status(500).json({ error: error.message || "Erro ao buscar mensagens" });
  }
};

/**
 * Fixar/desfixar mensagem
 * POST /messages/:messageId/pin
 */
export const pinMessage = async (req: Request, res: Response): Promise<Response> => {
  const { messageId } = req.params;
  const { pinned } = req.body as { pinned: boolean };
  const { companyId } = req.user;

  try {
    const message = await Message.findOne({
      where: { id: messageId, companyId }
    });

    if (!message) {
      return res.status(404).json({ error: "Mensagem não encontrada" });
    }

    await message.update({ isStarred: pinned });

    // Emitir via EventBus centralizado (com broadcast)
    const ticket = await Ticket.findByPk(message.ticketId);
    if (ticket) {
      const { messageEventBus: msgBus } = await import("../services/MessageServices/MessageEventBus");
      msgBus.publishMessageUpdated(
        companyId,
        ticket.id,
        ticket.uuid,
        message.id,
        message
      );
    }

    return res.json({
      success: true,
      message: pinned ? "Mensagem fixada" : "Mensagem desfixada"
    });
  } catch (error: any) {
    console.error("[pinMessage] Erro:", error);
    return res.status(500).json({ error: error.message || "Erro ao fixar mensagem" });
  }
};

/**
 * Listar mensagens fixadas de um ticket
 * GET /messages/:ticketId/pinned
 */
export const listPinnedMessages = async (req: Request, res: Response): Promise<Response> => {
  const { ticketId } = req.params;
  const { companyId } = req.user;

  try {
    const ticket = await Ticket.findOne({
      where: { id: ticketId, companyId }
    });

    if (!ticket) {
      return res.status(404).json({ error: "Ticket não encontrado" });
    }

    // Trava canônica de visibilidade (dono/gerenciado/carteira/conexão/ghost)
    const requestingUser = await User.findByPk(req.user.id);
    try {
      await assertTicketVisibility(ticket, requestingUser, companyId);
    } catch {
      return res.status(403).json({ error: "FORBIDDEN_TICKET_ACCESS" });
    }

    const relatedTickets = await Ticket.findAll({
      where: {
        companyId,
        contactId: ticket.contactId,
        whatsappId: ticket.whatsappId,
        isGroup: ticket.isGroup
      },
      attributes: ["id"]
    });

    const ticketIds = relatedTickets.map(t => t.id);

    const messages = await Message.findAll({
      where: {
        ticketId: { [Op.in]: ticketIds },
        companyId,
        isStarred: true,
        isDeleted: false
      },
      attributes: ["id", "fromMe", "body", "createdAt", "ticketId", "mediaType", "participant", "senderName", "contactId"],
      include: [
        {
          model: Contact,
          as: "contact",
          attributes: ["id", "name", "profilePicUrl"]
        }
      ],
      order: [["createdAt", "DESC"]],
      limit: 50
    });

    return res.json({ messages });
  } catch (error: any) {
    console.error("[listPinnedMessages] Erro:", error);
    return res.status(500).json({ error: error.message || "Erro ao listar mensagens fixadas" });
  }
};

/**
 * Listar mídia compartilhada de uma conversa
 * GET /messages/:ticketId/media?type=image|video|document|audio
 */
export const listSharedMedia = async (req: Request, res: Response): Promise<Response> => {
  const { ticketId } = req.params;
  const { type = "all", pageNumber = "1" } = req.query as { type?: string; pageNumber?: string };
  const { companyId } = req.user;

  try {
    const ticket = await Ticket.findOne({
      where: { id: ticketId, companyId }
    });

    if (!ticket) {
      return res.status(404).json({ error: "Ticket não encontrado" });
    }

    // Trava canônica de visibilidade (dono/gerenciado/carteira/conexão/ghost)
    const requestingUser = await User.findByPk(req.user.id);
    try {
      await assertTicketVisibility(ticket, requestingUser, companyId);
    } catch {
      return res.status(403).json({ error: "FORBIDDEN_TICKET_ACCESS" });
    }

    const relatedTickets = await Ticket.findAll({
      where: {
        companyId,
        contactId: ticket.contactId,
        whatsappId: ticket.whatsappId,
        isGroup: ticket.isGroup
      },
      attributes: ["id"]
    });

    const ticketIds = relatedTickets.map(t => t.id);

    // Filtrar por tipo de mídia
    const mediaTypeFilter: any = {};
    if (type === "image") {
      mediaTypeFilter.mediaType = "image";
    } else if (type === "video") {
      mediaTypeFilter.mediaType = "video";
    } else if (type === "document") {
      mediaTypeFilter.mediaType = { [Op.in]: ["document", "application"] };
    } else if (type === "audio") {
      mediaTypeFilter.mediaType = { [Op.in]: ["audio", "ptt"] };
    } else {
      // Todos os tipos de mídia
      mediaTypeFilter.mediaType = { [Op.notIn]: ["chat", "extendedTextMessage", "conversation", "reactionMessage", "call_log", ""] };
    }

    const limit = 30;
    const offset = limit * (Number(pageNumber) - 1);

    const { count, rows: messages } = await Message.findAndCountAll({
      where: {
        ticketId: { [Op.in]: ticketIds },
        companyId,
        mediaUrl: { [Op.not]: null, [Op.ne]: "" },
        isDeleted: false,
        ...mediaTypeFilter
      },
      attributes: ["id", "fromMe", "body", "mediaUrl", "mediaType", "createdAt", "ticketId", "participant", "senderName", "contactId", "companyId"],
      include: [
        {
          model: Contact,
          as: "contact",
          attributes: ["id", "name"]
        }
      ],
      limit,
      offset,
      order: [["createdAt", "DESC"]]
    });

    const hasMore = count > offset + messages.length;

    return res.json({
      messages,
      count,
      hasMore
    });
  } catch (error: any) {
    console.error("[listSharedMedia] Erro:", error);
    return res.status(500).json({ error: error.message || "Erro ao listar mídia" });
  }
};

/**
 * Ressincronizar mensagens de um ticket (sem apagar histórico)
 * POST /messages/:ticketId/clear
 */
export const clearTicketMessages = async (req: Request, res: Response): Promise<Response> => {
  const { ticketId } = req.params;
  const { companyId } = req.user;
  const { periodMonths = 0 } = req.body;

  try {
    const result = await ResyncTicketMessagesService({ 
      ticketId, 
      companyId, 
      periodMonths 
    });
    
    if (!result.success) {
      return res.status(400).json({
        success: false,
        error: result.error
      });
    }

    return res.json({
      success: true,
      existing: result.existing,
      message: result.message
    });

  } catch (error: any) {
    console.error("[clearTicketMessages] Erro:", error);
    return res.status(500).json({ error: error.message || "Erro ao ressincronizar mensagens" });
  }
};

/**
 * Ressincronizar histórico do ticket via ImportHistoryQueue
 * POST /messages/:ticketId/resync
 * Body: { periodMonths: 0 | 1 | 3 | 6 }
 */
export const resyncTicketHistory = async (req: Request, res: Response): Promise<Response> => {
  const { ticketId } = req.params;
  const { periodMonths = 0 } = req.body;
  const { companyId } = req.user;

  // Validar período (mesmo contrato do import-history)
  const validPeriods = [0, 1, 3, 6];
  if (!validPeriods.includes(Number(periodMonths))) {
    return res.status(400).json({
      success: false,
      error: "Período inválido. Use 0 (completo), 1, 3 ou 6 meses."
    });
  }

  try {
    // Buscar ticket validando tenant (companyId) antes de qualquer operação
    const ticket = await Ticket.findOne({
      where: { id: ticketId, companyId },
      include: [{ model: Whatsapp, as: "whatsapp" }]
    });

    if (!ticket) {
      return res.status(404).json({ error: "Ticket não encontrado" });
    }

    // Trava canônica de visibilidade (dono/gerenciado/carteira/conexão/ghost)
    const requestingUser = await User.findByPk(req.user.id);
    try {
      await assertTicketVisibility(ticket, requestingUser, companyId);
    } catch {
      return res.status(403).json({ error: "FORBIDDEN_TICKET_ACCESS" });
    }

    if (ticket.channel !== "whatsapp") {
      return res.status(400).json({ error: "Canal não suportado para ressincronização" });
    }

    if (!ticket.whatsapp || ticket.whatsapp.status !== "CONNECTED") {
      return res.status(400).json({ error: "Conexão WhatsApp não está ativa" });
    }

    const io = getIO();
    const eventName = `resync-${ticketId}`;
    const namespace = `/workspace-${companyId}`;

    const emitProgress = (current: number, total: number, state: string, date?: string) => {
      io.of(namespace).emit(eventName, {
        action: "update",
        status: { this: current, all: total, state, date }
      });
    };

    // Feedback imediato na UI; o progresso granular chega via
    // importHistory-${ticketId} (frontend escuta os dois canais)
    emitProgress(0, -1, "FETCHING", "Buscando mensagens do WhatsApp...");

    // Enfileirar — dedup por jobId `import-${ticketId}` na fila cobre clique
    // duplo/retry, dispensando o antigo dedup em memória (resyncInFlight)
    const { queueImportHistory } = require("../services/MessageServices/ImportHistoryQueue");
    await queueImportHistory({
      ticketId: ticket.id,
      companyId,
      periodMonths: Number(periodMonths),
      downloadMedia: false,
      requestedBy: "manual_resync"
    });

    return res.status(200).json({
      started: true,
      message: `Ressincronização iniciada para ticket ${ticketId}`
    });

  } catch (error: any) {
    console.error("[resyncTicketHistory] Erro:", error);
    try {
      const io = getIO();
      io.of(`/workspace-${companyId}`).emit(`resync-${ticketId}`, {
        action: "update",
        status: { this: 0, all: 0, state: "ERROR", date: error?.message || "Erro ao enfileirar ressincronização" }
      });
    } catch { }
    return res.status(500).json({ error: error.message || "Erro ao ressincronizar histórico" });
  }
};
