import fs from "fs";
import path from "path";
import Contact from "../../models/Contact";
import Whatsapp from "../../models/Whatsapp";
import WhatsappTemplate from "../../models/WhatsappTemplate";
import Ticket from "../../models/Ticket";
import Message from "../../models/Message";
import AppError from "../../errors/AppError";
import logger from "../../utils/logger";
import CreateTicketService from "../TicketServices/CreateTicketService";
import GetWhatsAppAdapter from "../../helpers/GetWhatsAppAdapter";
import CreateMessageService from "../MessageServices/CreateMessageService";
import GetTemplateDefinition, { TemplateDefinition } from "./GetTemplateDefinition";
import { getSendCostBrl } from "./WabaPricingService";
import MapTemplateParameters from "./MapTemplateParameters";
import { Op } from "sequelize";  // NOVO: para query de ticket existente
import { safeNormalizePhoneNumber } from "../../utils/phone";
import { buildOfficialPreviewData } from "../../utils/officialMessagePreview";

interface SendTemplateToContactParams {
  whatsappId: number;
  contactId: number;
  companyId: number;
  userId: number | null;  // null = ticket fica em AGUARDANDO (sem usuário atribuído)
  queueId?: number;
  templateName: string;
  languageCode?: string;
  components?: any[];
  variablesConfig?: Record<string, any>;  // NOVO: mapeamento de variáveis
  statusTicket?: string;  // Status do ticket: "open", "pending", "closed"
  headerMediaFile?: Express.Multer.File;  // Mídia do header enviada no momento do envio
  ticketId?: number;  // Registra o envio neste ticket, qualquer que seja o status
}

interface SendTemplateToContactResult {
  ticket: Ticket;
  message: Message;
}

const SendTemplateToContact = async ({
  whatsappId,
  contactId,
  companyId,
  userId,
  queueId,
  templateName,
  languageCode = "pt_BR",
  components,
  variablesConfig,  // NOVO
  statusTicket = "open",  // Status padrão: open, mas pode ser "pending" ou "closed"
  headerMediaFile,
  ticketId
}: SendTemplateToContactParams): Promise<SendTemplateToContactResult> => {
  try {
    logger.info(
      `[SendTemplateToContact] Enviando template ${templateName} para contactId=${contactId} via whatsappId=${whatsappId}`
    );

    const whatsapp = await Whatsapp.findOne({ where: { id: whatsappId, companyId } });
    if (!whatsapp) {
      throw new AppError("WhatsApp não encontrado", 404);
    }

    if (whatsapp.channelType !== "official") {
      throw new AppError("Conexão não é API Oficial", 400);
    }

    const contact = await Contact.findOne({ where: { id: contactId, companyId } });
    if (!contact) {
      throw new AppError("Contato não encontrado", 404);
    }

    if (contact.isGroup) {
      throw new AppError("Envio de template não é suportado para grupos", 400);
    }

    // Buscar definição do template para saber quais parâmetros espera
    let templateDefinition: TemplateDefinition | null = null;
    try {
      templateDefinition = await GetTemplateDefinition(
        whatsappId,
        templateName,
        languageCode
      );
      logger.info(
        `[SendTemplateToContact] Template ${templateName} tem ${templateDefinition.parameters.length} parâmetros e ${templateDefinition.buttons.length} botões`
      );
    } catch (err: any) {
      logger.warn(
        `[SendTemplateToContact] Não foi possível buscar definição do template: ${err.message}`
      );
    }

    // Montar components automaticamente se:
    // 1. components não foi fornecido E
    // 2. template tem parâmetros esperados
    let finalComponents = components;
    
    // DEBUG: Log para verificar o que está chegando
    console.log("[SendTemplateToContact] components recebido:", JSON.stringify(components));
    console.log("[SendTemplateToContact] variablesConfig recebido:", JSON.stringify(variablesConfig));
    
    if ((!finalComponents || finalComponents.length === 0) && templateDefinition) {
      if (templateDefinition.parameters.length > 0) {
        finalComponents = MapTemplateParameters(
          templateDefinition.parameters,
          contact,
          variablesConfig  // NOVO: passar mapeamento configurado
        );
        logger.info(
          `[SendTemplateToContact] Auto-mapeamento de parâmetros concluído`
        );
      }
    } else if (finalComponents && finalComponents.length > 0) {
      logger.info(`[SendTemplateToContact] Usando components pré-mapeados (${finalComponents.length} componentes)`);
    }

    // Obter adapter oficial ANTES de montar header (preciso do uploadMedia)
    const adapter = await GetWhatsAppAdapter(whatsapp);
    if (adapter.channelType !== "official") {
      throw new AppError("Adapter obtido não é API Oficial", 500);
    }

    const official: any = adapter as any;
    if (typeof official.sendTemplate !== "function") {
      throw new AppError("Adapter oficial não suporta envio de templates", 500);
    }

    // Se template tem HEADER com mídia (DOCUMENT/IMAGE/VIDEO), a Meta exige a
    // mídia real no envio (link público ou media_id). O example.header_handle
    // retornado na definição é um token opaco do Resumable Upload — NÃO é
    // baixável nem reutilizável. Resolver a mídia nesta ordem:
    //   1. Arquivo enviado junto na requisição (headerMediaFile)
    //   2. Arquivo persistido na criação do template (WhatsappTemplate.headerMediaPath)
    //   3. Erro claro pedindo a mídia
    let sentHeaderMediaUrl: string | undefined;
    if (templateDefinition?.headerFormat &&
      ["DOCUMENT", "IMAGE", "VIDEO"].includes(templateDefinition.headerFormat)) {

      logger.info(`[SendTemplateToContact] Template tem header ${templateDefinition.headerFormat} - resolvendo mídia`);

      const backendUrl = process.env.BACKEND_URL || "http://localhost:8080";
      let mediaPublicUrl: string | undefined;
      let localRelPath: string | undefined;

      if (headerMediaFile) {
        // Mídia fornecida no momento do envio (multer já gravou em disco)
        const companyDir = path.resolve("public", `company${companyId}`);
        const filePath = path.join(companyDir, headerMediaFile.filename);
        localRelPath = headerMediaFile.filename;
        if (!fs.existsSync(filePath)) {
          // Fallback: arquivo pode ter ido para subpasta conforme uploadConfig
          logger.warn(`[SendTemplateToContact] Arquivo de header não encontrado em ${filePath}`);
        }
        mediaPublicUrl = `${backendUrl}/public/company${companyId}/${headerMediaFile.filename}`;
      } else {
        // Reusar arquivo persistido quando o template foi criado pelo app
        const localTemplate = await WhatsappTemplate.findOne({
          where: { whatsappId, companyId, name: templateName, language: languageCode }
        });
        if (localTemplate?.headerMediaPath) {
          const filePath = path.resolve("public", `company${companyId}`, localTemplate.headerMediaPath);
          if (fs.existsSync(filePath)) {
            localRelPath = localTemplate.headerMediaPath;
            mediaPublicUrl = `${backendUrl}/public/company${companyId}/${localTemplate.headerMediaPath}`;
          }
        }

        // Templates criados no WhatsApp Manager podem devolver URL real no
        // header_handle (CDN Meta) — só usar se for http(s)
        if (!mediaPublicUrl && /^https?:\/\//.test(templateDefinition.headerHandle || "")) {
          mediaPublicUrl = templateDefinition.headerHandle;
        }
      }

      if (!mediaPublicUrl) {
        throw new AppError(
          "Este template possui mídia no cabeçalho (imagem, vídeo ou documento). " +
          "Anexe o arquivo no momento do envio para continuar.",
          400
        );
      }

      try {
        // Upload para a Media API e uso de media_id no parâmetro do header
        const mediaId = await official.uploadMedia(
          mediaPublicUrl,
          templateDefinition.headerFormat.toLowerCase() as "document" | "image" | "video"
        );

        logger.info(`[SendTemplateToContact] Upload concluído, media_id: ${mediaId}`);

        sentHeaderMediaUrl = localRelPath;

        const headerComponent: any = {
          type: "header",
          parameters: [{
            type: templateDefinition.headerFormat.toLowerCase(),
            [templateDefinition.headerFormat.toLowerCase()]: {
              id: mediaId
            }
          }]
        };

        finalComponents = finalComponents
          ? [headerComponent, ...finalComponents]
          : [headerComponent];

      } catch (uploadError: any) {
        logger.error(`[SendTemplateToContact] Erro no upload de mídia: ${uploadError.message}`);
        throw uploadError;
      }
    }

    console.log("[SendTemplateToContact] finalComponents antes de enviar:", JSON.stringify(finalComponents, null, 2));

    const normalizedRecipient = safeNormalizePhoneNumber(contact.canonicalNumber || contact.number);
    const recipient = normalizedRecipient?.canonical;
    if (!recipient || recipient.replace(/\D/g, "").length < 10) {
      throw new AppError(
        `Número do contato inválido para envio de template: "${contact.number}" (canonical: "${recipient || ""}")`,
        400
      );
    }

    // ENVIAR TEMPLATE PRIMEIRO (antes de criar ticket)
    // Se falhar, lança exceção e não cria ticket
    const sent = await official.sendTemplate(
      recipient,
      templateName,
      languageCode,
      finalComponents
    );

    logger.info(
      `[SendTemplateToContact] Template ${templateName} enviado com sucesso. messageId=${sent.id}`
    );

    // APENAS APÓS SUCESSO DO ENVIO: Verificar se já existe ticket aberto
    // Se existir, REUSAR o ticket (especialmente importante para campanhas)
    let ticket = await Ticket.findOne({
      where: {
        contactId: contact.id,
        whatsappId,
        companyId,
        ...(ticketId
          ? { id: ticketId }
          : { status: { [Op.or]: ["open", "pending"] } })
      }
    });

    if (ticket) {
      logger.info(
        `[SendTemplateToContact] Reusando ticket existente #${ticket.id} para mensagem enviada`
      );
      // Se a campanha pede status "pending", garantir que fique em AGUARDANDO (sem userId)
      if (statusTicket === "pending") {
        if (ticket.status !== "pending" || ticket.userId !== null) {
          await ticket.update({
            status: "pending",
            userId: null  // Sem usuário = fica em AGUARDANDO
          });
          logger.info(
            `[SendTemplateToContact] Ticket #${ticket.id} atualizado para status="pending" (AGUARDANDO)`
          );
        }
      } else if (statusTicket === "open" && userId) {
        // Se status for "open" e tiver usuário, atribuir ao usuário
        if (ticket.status !== "open" || ticket.userId !== userId) {
          await ticket.update({
            status: "open",
            userId
          });
          logger.info(
            `[SendTemplateToContact] Ticket #${ticket.id} atualizado para status="open" com userId=${userId}`
          );
        }
      }
    } else {
      // Criar novo ticket apenas se não existir um aberto
      // Usar o statusTicket da campanha (pode ser "open", "pending" ou "closed")
      const finalStatus = statusTicket === "closed" ? "open" : statusTicket; // Se closed, cria como open e fecha depois
      // Para status "pending", não atribuir usuário (fica em AGUARDANDO)
      const finalUserId = finalStatus === "pending" ? null : userId;
      ticket = await CreateTicketService({
        contactId: contact.id,
        status: finalStatus,
        userId: finalUserId,
        companyId,
        queueId,
        whatsappId: String(whatsappId)
      });
      logger.info(
        `[SendTemplateToContact] Novo ticket #${ticket.id} criado com status="${finalStatus}" userId=${finalUserId} para mensagem enviada com sucesso`
      );
    }

    // Construir corpo da mensagem para salvar no histórico
    let messageBody = templateDefinition?.body || `Template: ${templateName}`;
    let mediaUrl: string | undefined = undefined;
    let mediaType: string | undefined = undefined;

    // Substituir variáveis no corpo da mensagem (garantir texto salvo mesmo com header de imagem)
    if (finalComponents) {
      // Pegar parâmetros do BODY
      const bodyComponent = finalComponents.find(c => c.type === "body");

      // Se existe templateDefinition.body, substitui placeholders; senão, monta texto a partir dos parâmetros
      if (bodyComponent?.parameters) {
        const texts: string[] = [];
        bodyComponent.parameters.forEach((param: any, index: number) => {
          if (param.type === "text") {
            if (templateDefinition?.body) {
              messageBody = messageBody.replace(new RegExp(`\\{\\{${index + 1}\\}\\}`, 'g'), param.text);
            }
            texts.push(param.text);
          }
        });

        // Se não havia templateDefinition.body, usa os textos concatenados
        if (!templateDefinition?.body && texts.length) {
          messageBody = texts.join("\n");
        }
      }
    }

    // Adicionar informação do header se for documento/imagem/vídeo
    if (templateDefinition && templateDefinition.headerFormat && ["DOCUMENT", "IMAGE", "VIDEO"].includes(templateDefinition.headerFormat)) {
      mediaType = templateDefinition.headerFormat.toLowerCase();
      mediaUrl = sentHeaderMediaUrl; // Caminho local relativo (exibível no chat)

      logger.info(`[SendTemplateToContact] Salvando ${mediaType} na mensagem: ${mediaUrl}`);
    }

    const message = await CreateMessageService({
      messageData: {
        wid: sent.id,
        ticketId: ticket.id,
        contactId: contact.id,
        body: messageBody,  // Corpo formatado com variáveis substituídas
        fromMe: true,
        read: true,
        mediaType: mediaType || "template",  // "document", "image", "video", ou "template"
        mediaUrl,  // URL do arquivo se houver
        ack: sent.ack ?? 1,
        remoteJid: ticket.contact?.remoteJid,
        dataJson: buildOfficialPreviewData({
          body: messageBody,
          footer: templateDefinition?.footer || "",
          buttons: (templateDefinition?.buttons || []).map((button, index) => ({
            id: `tpl-btn-${index + 1}`,
            text: button.text,
            type: button.type
          })),
          meta: {
            kind: "template",
            templateName,
            languageCode
          }
        }) || null,
        isCampaign: true  // Evita emitir para a sala da conversa (background)
      },
      companyId
    });

    // Carimba o custo estimado por envio (R$) conforme a categoria do template
    // e a tarifa vigente na tabela de pricing (pricing_analytics ou manual)
    try {
      const estimatedCost = templateDefinition?.category
        ? await getSendCostBrl({
            companyId,
            whatsappId,
            category: templateDefinition.category
          })
        : null;
      if (estimatedCost !== null && estimatedCost !== undefined) {
        await message.update({ estimatedCost });
      }
    } catch (costErr: any) {
      logger.warn(
        `[SendTemplateToContact] Falha ao registrar custo estimado: ${costErr.message}`
      );
    }

    // Se statusTicket for "closed", fechar o ticket após enviar a mensagem
    if (statusTicket === "closed" && ticket.status !== "closed") {
      await ticket.update({ status: "closed" });
      logger.info(`[SendTemplateToContact] Ticket #${ticket.id} fechado conforme configuração da campanha`);
    }

    // Atualizar data do último template enviado no ticket
    await ticket.update({ lastTemplateSentAt: new Date() });
    logger.info(`[SendTemplateToContact] Ticket #${ticket.id} atualizado com lastTemplateSentAt`);

    return { ticket, message };
  } catch (error: any) {
    logger.error("[SendTemplateToContact] Erro ao enviar template para contato", {
      message: error.message
    });
    throw error;
  }
};

export default SendTemplateToContact;
