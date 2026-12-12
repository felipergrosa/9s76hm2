import { getIO } from "../../libs/socket";
import Ticket from "../../models/Ticket";
import Contact from "../../models/Contact";
import Message from "../../models/Message";
import Queue from "../../models/Queue";
import Tag from "../../models/Tag";
import User from "../../models/User";
import AppError from "../../errors/AppError";
import ShowTicketService from "./ShowTicketService";
import UpdateTicketService from "./UpdateTicketService";
import Whatsapp from "../../models/Whatsapp";
import Company from "../../models/Company";
import { createBulkMessageSender, WindowTemplate } from "./BulkMessageSender";
import ContactTag from "../../models/ContactTag";
import TicketTag from "../../models/TicketTag";
import logger from "../../utils/logger";
import { Op } from "sequelize";
import GetUserPersonalTagContactIds from "../../helpers/GetUserPersonalTagContactIds";
import { hasPermissionAsync } from "../../helpers/PermissionAdapter";
import userCanAccessConnection from "../../helpers/userCanAccessConnection";

interface BulkProcessOptions {
  ticketIds: number[];
  companyId: number;
  userId: number;
  
  // Opções de Resposta
  responseType: 'none' | 'standard' | 'ai' | 'manual';
  responseMessage?: string;
  aiAgentId?: number;
  // Template por conexão oficial para tickets fora da janela de 24h
  windowTemplates?: Record<string, WindowTemplate>;
  
  // Opções de Catalogação
  kanbanLaneId?: number;
  tagIds?: number[];
  newStatus?: 'pending' | 'open' | 'closed';
  
  // Opções Adicionais
  closeTicket?: boolean;
  addNote?: string;
  queueId?: number;
  assignedUserId?: number; // ID do usuário para atribuir os tickets
}

interface TicketProcessResult {
  ticketId: number;
  contactName?: string;
  success: boolean;
  error?: string;
  actions?: string[];
}

interface ProcessResult {
  total: number;
  processed: number;
  success: number;
  errors: number;
  details: TicketProcessResult[];
  startTime: Date;
  endTime?: Date;
  duration?: number;
}

const BulkProcessTicketsService = async (
  options: BulkProcessOptions
): Promise<ProcessResult> => {
  const {
    ticketIds,
    companyId,
    userId,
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
    assignedUserId
  } = options;

  const io = getIO();
  const startTime = new Date();

  // Validações iniciais
  if (!Array.isArray(ticketIds) || ticketIds.length === 0) {
    throw new AppError("Nenhum ticket fornecido para processamento", 400);
  }

  if (ticketIds.length > 1000) {
    throw new AppError("Limite máximo de 1000 tickets por processamento", 400);
  }

  // Validar usuário
  const user = await User.findOne({
    where: { id: userId, companyId }
  });

  if (!user) {
    throw new AppError("Usuário não encontrado", 404);
  }

  // Validar tags se fornecidas
  if (tagIds && tagIds.length > 0) {
    const tags = await Tag.findAll({
      where: {
        id: { [Op.in]: tagIds },
        companyId
      }
    });

    if (tags.length !== tagIds.length) {
      throw new AppError("Uma ou mais tags são inválidas", 400);
    }
  }

  // Validar lane do kanban (tag com kanban=1 da empresa; 0 = "Em aberto")
  if (kanbanLaneId !== undefined && kanbanLaneId !== null && Number(kanbanLaneId) > 0) {
    const lane = await Tag.findOne({
      where: { id: kanbanLaneId, companyId, kanban: 1 }
    });
    if (!lane) {
      throw new AppError("Lane de kanban inválida", 400);
    }
  }

  // Validar fila se fornecida
  if (queueId) {
    const queue = await Queue.findOne({
      where: { id: queueId, companyId }
    });

    if (!queue) {
      throw new AppError("Fila não encontrada", 404);
    }
  }

  // Validar usuário atribuído (tenant) se fornecido
  if (assignedUserId) {
    const assignedUser = await User.findOne({
      where: { id: assignedUserId, companyId }
    });

    if (!assignedUser) {
      throw new AppError("Usuário atribuído não encontrado", 404);
    }
  }

  // Escopo de visibilidade do requisitante: bulk só processa tickets que o
  // usuário pode ver — antes ticketIds arbitrários de outros atendentes eram
  // aceitos se o usuário tinha a permissão granular da ação.
  const walletResult = await GetUserPersonalTagContactIds(Number(userId), companyId);
  const canViewAllUsers =
    user.super === true ||
    user.profile === "admin" ||
    (await hasPermissionAsync(user, "tickets.view-all-users"));
  const isExcludeSupervisor =
    walletResult.supervisorViewMode === "exclude" &&
    (walletResult.excludedUserIds?.length ?? 0) > 0;

  const visibilityConditions: any[] = [];
  if (isExcludeSupervisor) {
    visibilityConditions.push({
      [Op.or]: [
        { userId: { [Op.notIn]: walletResult.excludedUserIds } },
        { userId: Number(userId) },
        { userId: null }
      ]
    });
  } else if (!canViewAllUsers) {
    const managedUserIds = walletResult.managedUserIds || [];
    visibilityConditions.push({
      [Op.or]: [
        { userId: Number(userId) },
        { userId: null },
        ...(managedUserIds.length > 0
          ? [{ userId: { [Op.in]: managedUserIds } }]
          : [])
      ]
    });
  }
  if (!user.super && (user.allowedConnectionIds || []).length > 0) {
    visibilityConditions.push({ whatsappId: { [Op.in]: user.allowedConnectionIds } });
  }
  const privateUsers = await User.findAll({
    where: { companyId, isPrivate: true },
    attributes: ["id"]
  });
  const privateUserIds = privateUsers.map(u => u.id);
  if (privateUserIds.length > 0) {
    visibilityConditions.push({
      [Op.or]: [
        { userId: { [Op.notIn]: privateUserIds } },
        { userId: Number(userId) },
        { userId: null }
      ]
    });
  }

  // Buscar tickets válidos (restritos ao escopo de visibilidade)
  const tickets = await Ticket.findAll({
    where: {
      id: { [Op.in]: ticketIds },
      companyId,
      ...(visibilityConditions.length > 0 ? { [Op.and]: visibilityConditions } : {})
    },
    include: [
      {
        model: Contact,
        as: "contact"
      },
      // Usados no envio (tipo da conexão) e nas variáveis da mensagem
      { model: Queue, as: "queue", attributes: ["id", "name"] },
      { model: User, as: "user", attributes: ["id", "name"] },
      { model: Company, as: "company", attributes: ["id", "name"] },
      {
        model: Whatsapp,
        as: "whatsapp",
        attributes: ["id", "name", "status", "channelType", "allowedTemplates"]
      }
    ]
  });

  if (tickets.length === 0) {
    throw new AppError("Nenhum ticket válido encontrado", 404);
  }

  // Conexão é fronteira dura: o atendente de destino precisa ter acesso a
  // TODAS as conexões dos tickets alvo — senão criaria "órfãos".
  if (assignedUserId) {
    const assignee = await User.findOne({
      where: { id: assignedUserId, companyId },
      attributes: ["id", "super", "allowedConnectionIds", "name"]
    });
    if (!assignee) {
      throw new AppError("Usuário de destino não encontrado", 404);
    }
    const distinctConns = [
      ...new Set(tickets.map(t => t.whatsappId).filter(Boolean))
    ];
    if (
      distinctConns.some(
        (wId: number) => !userCanAccessConnection(assignee, wId)
      )
    ) {
      throw new AppError(
        `O usuário ${assignee.name} não tem acesso a todas as conexões dos tickets selecionados`,
        403
      );
    }
  }

  logger.info(`[BulkProcess] Iniciando processamento de ${tickets.length} tickets`);

  const result: ProcessResult = {
    total: tickets.length,
    processed: 0,
    success: 0,
    errors: 0,
    details: [],
    startTime
  };

  // "standard" é o nome antigo de "manual" (o modal envia "manual")
  const sendMessage =
    (responseType === 'manual' || responseType === 'standard') && responseMessage?.trim()
      ? createBulkMessageSender({ companyId, body: responseMessage, windowTemplates })
      : null;

  // Processar tickets em lotes de 50
  const batchSize = 50;
  const batches = [];
  
  for (let i = 0; i < tickets.length; i += batchSize) {
    batches.push(tickets.slice(i, i + batchSize));
  }

  for (let batchIndex = 0; batchIndex < batches.length; batchIndex++) {
    const batch = batches[batchIndex];
    
    logger.info(`[BulkProcess] Processando lote ${batchIndex + 1}/${batches.length}`);

    // Processar tickets do lote em paralelo
    const batchPromises = batch.map(async (ticket) => {
      const ticketResult: TicketProcessResult = {
        ticketId: ticket.id,
        contactName: ticket.contact?.name,
        success: false,
        actions: []
      };
      // Falha de envio não impede as demais alterações, mas o ticket conta como erro
      let responseError: string | undefined;

      try {
        // Declarar variável de controle para emissão de eventos de contato
        let contactUpdated = false;

        // 1. Enviar resposta (se configurado)
        if (sendMessage) {
          try {
            const outcome = await sendMessage(ticket);
            ticketResult.actions?.push(
              {
                message: 'Resposta enviada',
                template: 'Template enviado (fora da janela de 24h)',
                duplicate: 'Contato já incluído no envio por outro ticket'
              }[outcome]
            );
          } catch (error: any) {
            responseError = error?.message || 'Erro ao enviar mensagem';
            logger.error(`[BulkProcess] Erro ao enviar mensagem para ticket ${ticket.id}: ${responseError}`);
            ticketResult.actions?.push('Erro ao enviar resposta');
          }
        }

        // 2. Enviar resposta com IA (se configurado)
        if (responseType === 'ai' && aiAgentId) {
          try {
            const SendAIResponseService = (await import("./SendAIResponseService")).default;
            const aiResult = await SendAIResponseService({ 
              ticketId: ticket.id, 
              aiAgentId, 
              companyId 
            });
            
            if (aiResult.success) {
              ticketResult.actions?.push('Resposta IA enviada');
            } else {
              responseError = aiResult.error || 'Erro ao enviar resposta IA';
              ticketResult.actions?.push(`Erro IA: ${aiResult.error}`);
            }
          } catch (error) {
            responseError = 'Erro ao enviar resposta IA';
            logger.error(`[BulkProcess] Erro ao enviar resposta IA para ticket ${ticket.id}:`, error);
            ticketResult.actions?.push('Erro ao enviar resposta IA');
          }
        }

        // 3. Adicionar tags ao CONTATO APENAS (não ao ticket)
        if (tagIds && tagIds.length > 0) {
          try {
            logger.info(`[BulkProcess] Processando ${tagIds.length} tags para ticket ${ticket.id}, contactId: ${ticket.contactId}`);
            
            // Tags vão APENAS para o contato, NÃO para o ticket
            if (ticket.contactId) {
              const contact = await Contact.findByPk(ticket.contactId);
              if (contact) {
                logger.info(`[BulkProcess] Adicionando ${tagIds.length} tags ao contato ${contact.id}`);
                
                // ADICIONAR tags sem limpar as existentes (comportamento correto)
                // Usar ContactTag.bulkCreate em vez de $add para incluir companyId
                
                const contactTagsData = tagIds.map((tagId: number) => ({
                  tagId,
                  contactId: contact.id,
                  companyId
                }));
                
                await ContactTag.bulkCreate(contactTagsData, { 
                  ignoreDuplicates: true  // Ignora se já existir (contactId + tagId único)
                });
                ticketResult.actions?.push(`${tagIds.length} tag(s) adicionada(s) ao contato`);
                contactUpdated = true;
                
                logger.info(`[BulkProcess] Tags adicionadas com sucesso ao contato ${contact.id}`);
                
                // Emitir evento de atualização do contato com tags atualizadas
                const contactWithTags = await Contact.findByPk(contact.id, {
                  include: [
                    {
                      association: "tags",
                      attributes: ["id", "name", "color", "kanban"]
                    }
                  ]
                });
                
                logger.info(`[BulkProcess] Contato recarregado com ${contactWithTags?.tags?.length || 0} tags`);
                
                io.of(`/workspace-${companyId}`).emit(`company-${companyId}-contact`, {
                  action: "update",
                  contact: contactWithTags
                });
                
                logger.info(`[BulkProcess] Evento socket emitido para contato ${contact.id}`);
              } else {
                logger.warn(`[BulkProcess] Contato ${ticket.contactId} não encontrado para ticket ${ticket.id}`);
                ticketResult.actions?.push('Erro: contato não encontrado');
              }
            } else {
              logger.warn(`[BulkProcess] Ticket ${ticket.id} não tem contactId`);
              ticketResult.actions?.push('Erro: ticket sem contato');
            }
          } catch (error) {
            logger.error(`[BulkProcess] Erro ao adicionar tags ao contato do ticket ${ticket.id}: ${error instanceof Error ? error.message : JSON.stringify(error)}`);
            ticketResult.actions?.push(`Erro ao adicionar tags ao contato: ${error instanceof Error ? error.message : 'Erro desconhecido'}`);
          }
        } else {
          logger.info(`[BulkProcess] Nenhuma tag para adicionar (tagIds: ${JSON.stringify(tagIds)})`);
        }

        // 3.5. Mover de lane do Kanban — mesma semântica do drag-drop:
        // remove as tags kanban atuais do ticket e aplica a nova lane.
        // kanbanLaneId=0 representa "Em aberto" (sem tag kanban).
        if (kanbanLaneId !== undefined && kanbanLaneId !== null) {
          try {
            const currentTicketTags = await TicketTag.findAll({
              where: { ticketId: ticket.id, companyId }
            });
            const currentTagIds = currentTicketTags.map(t => t.tagId);

            let kanbanTagIds: number[] = [];
            if (currentTagIds.length > 0) {
              const kanbanTags = await Tag.findAll({
                where: { id: { [Op.in]: currentTagIds }, kanban: 1, companyId }
              });
              kanbanTagIds = kanbanTags.map(t => t.id);
            }

            if (kanbanTagIds.length > 0) {
              await TicketTag.destroy({
                where: { ticketId: ticket.id, companyId, tagId: { [Op.in]: kanbanTagIds } }
              });
            }

            if (Number(kanbanLaneId) > 0) {
              await TicketTag.create({
                ticketId: ticket.id,
                tagId: Number(kanbanLaneId),
                companyId
              });
              ticketResult.actions?.push(`Movido para lane ${kanbanLaneId}`);
            } else {
              ticketResult.actions?.push('Movido para "Em aberto"');
            }

            // Emite update do ticket para o Kanban refletir a troca de lane
            // mesmo quando nenhum campo de status/fila mudou.
            const fullTicketAfterLane = await ShowTicketService(ticket.id, companyId);
            io.of(`/workspace-${companyId}`).emit(`company-${companyId}-ticket`, {
              action: "update",
              ticket: fullTicketAfterLane
            });
          } catch (error) {
            logger.error(`[BulkProcess] Erro ao mover ticket ${ticket.id} de lane:`, error);
            ticketResult.actions?.push('Erro ao mover de lane');
          }
        }

        // 4. Atualizar status/fila/usuário
        const updateData: any = {};
        
        // IMPORTANTE: Se resposta IA, SEMPRE configurar modo bot
        // (independente do status selecionado pelo usuário)
        if (responseType === 'ai' && aiAgentId) {
          updateData.isBot = true;
          updateData.status = 'bot';
          updateData.userId = null; // Remove atendente humano
          logger.info(`[BulkProcess] Ticket ${ticket.id} configurado para modo bot com agente ${aiAgentId}`);
        } else if (newStatus) {
          // Só aplica status selecionado se NÃO for resposta IA
          updateData.status = newStatus;
        }

        if (queueId) {
          updateData.queueId = queueId;
        }

        // Atribuir usuário aos tickets
        if (assignedUserId) {
          updateData.userId = assignedUserId;
          ticketResult.actions?.push(`Atribuído ao usuário ${assignedUserId}`);
        }

        if (closeTicket) {
          updateData.status = 'closed';
          updateData.isBot = false;
        }

        if (Object.keys(updateData).length > 0) {
          try {
            const { ticket: updatedTicket, oldStatus } = await UpdateTicketService({
              ticketData: updateData,
              ticketId: ticket.id,
              companyId
            });
            
            // Emitir evento Socket.IO DIRETO para garantir atualização em tempo real
            // O UpdateTicketService já emite via ticketEventBus, mas emitimos diretamente aqui como garantia
            const fullTicket = await ShowTicketService(ticket.id, companyId);
            
            // Se mudou de status, emitir delete para a aba antiga
            if (oldStatus && oldStatus !== fullTicket.status) {
              io.of(`/workspace-${companyId}`).emit(`company-${companyId}-ticket`, {
                action: "delete",
                ticketId: ticket.id,
                oldStatus
              });
            }
            
            // Emitir update com ticket completo
            io.of(`/workspace-${companyId}`).emit(`company-${companyId}-ticket`, {
              action: "update",
              ticket: fullTicket
            });
            
            ticketResult.actions?.push('Status/fila atualizado');
          } catch (error) {
            logger.error(`[BulkProcess] Erro ao atualizar ticket ${ticket.id}:`, error);
            ticketResult.actions?.push('Erro ao atualizar status');
          }
        }

        // 5. Adicionar nota interna (se configurado)
        if (addNote) {
          try {
            await Message.create({
              body: addNote,
              ticketId: ticket.id,
              contactId: ticket.contactId,
              fromMe: true,
              read: true,
              mediaType: 'chat',
              quotedMsgId: null,
              ack: 3,
              isPrivate: true,
              companyId
            });
            ticketResult.actions?.push('Nota adicionada');
          } catch (error) {
            logger.error(`[BulkProcess] Erro ao adicionar nota ao ticket ${ticket.id}:`, error);
            ticketResult.actions?.push('Erro ao adicionar nota');
          }
        }

        // 6. Carteiras agora são representadas por tags pessoais (#) - funcionalidade removida
        // A atribuição de responsáveis é feita via tags pessoais no ContactModal/BulkEditContactsModal

        // 7. Emitir eventos Socket.IO para contatos atualizados
        // Nota: eventos de ticket já são emitidos pelo UpdateTicketService via ticketEventBus
        if (contactUpdated && ticket.contactId) {
          try {
            const updatedContact = await Contact.findByPk(ticket.contactId, {
              attributes: ["id", "name", "number", "profilePicUrl", "email"],
              include: [
                {
                  association: "tags",
                  attributes: ["id", "name", "color", "kanban"]
                }
              ]
            });

            if (updatedContact) {
              io.of(`/workspace-${companyId}`).emit(`company-${companyId}-contact`, {
                action: "update",
                contact: updatedContact
              });
              logger.debug(`[BulkProcess] Evento socket emitido para contato ${ticket.contactId}`);
            }
          } catch (socketError) {
            logger.error(`[BulkProcess] Erro ao emitir evento socket para contato ${ticket.contactId}:`, socketError);
          }
        }

        if (responseError) {
          ticketResult.error = responseError;
          result.errors++;
        } else {
          ticketResult.success = true;
          result.success++;
        }

      } catch (error: any) {
        logger.error(`[BulkProcess] Erro ao processar ticket ${ticket.id}:`, error);
        ticketResult.success = false;
        ticketResult.error = error.message || 'Erro desconhecido';
        result.errors++;
      }

      result.processed++;
      result.details.push(ticketResult);

      // Emitir progresso via Socket.IO
      const progress = Math.round((result.processed / result.total) * 100);
      io.of(`/workspace-${companyId}`).emit(`company-${companyId}-bulk-process-progress`, {
        userId,
        progress,
        processed: result.processed,
        total: result.total,
        success: result.success,
        errors: result.errors
      });

      return ticketResult;
    });

    // Aguardar processamento do lote
    await Promise.all(batchPromises);

    // Pequeno delay entre lotes para não sobrecarregar
    if (batchIndex < batches.length - 1) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }

  result.endTime = new Date();
  result.duration = result.endTime.getTime() - result.startTime.getTime();

  logger.info(`[BulkProcess] Processamento concluído: ${result.success} sucesso, ${result.errors} erros em ${result.duration}ms`);

  // Emitir evento de conclusão
  io.of(`/workspace-${companyId}`).emit(`company-${companyId}-bulk-process-complete`, {
    userId,
    result
  });

  return result;
};

export default BulkProcessTicketsService;
