import {
  Table,
  Column,
  CreatedAt,
  UpdatedAt,
  Model,
  PrimaryKey,
  ForeignKey,
  BelongsTo,
  HasMany,
  AutoIncrement,
  Default,
  BeforeCreate,
  BelongsToMany,
  AllowNull,
  DataType
} from "sequelize-typescript";
import { v4 as uuidv4 } from "uuid";

import Contact from "./Contact";
import Message from "./Message";
import Queue from "./Queue";
import User from "./User";
import Whatsapp from "./Whatsapp";
import Company from "./Company";
import Tag from "./Tag";
import TicketTag from "./TicketTag";
import QueueIntegrations from "./QueueIntegrations";
import { format } from "date-fns";


@Table
class Ticket extends Model<Ticket> {
  @PrimaryKey
  @AutoIncrement
  @Column
  id: number;

  @Column({ defaultValue: "pending" })
  status: string;

  @Column
  unreadMessages: number;

  @Column
  flowWebhook: boolean;

  @Column
  lastFlowId: string;

  @Column
  hashFlowId: string;

  @Column
  flowStopped: string;

  @Column(DataType.JSON)
  dataWebhook: {} | null;ticketTrakingId: any;
;

  @Column
  lastMessage: string;

  @Default(false)
  @Column
  isGroup: boolean;

  @Column
  createdAt: Date;

  @UpdatedAt
  updatedAt: Date;

  @ForeignKey(() => User)
  @Column
  userId: number;

  @BelongsTo(() => User)
  user: User;

  @ForeignKey(() => Contact)
  @Column
  contactId: number;

  @BelongsTo(() => Contact)
  contact: Contact;

  @ForeignKey(() => Whatsapp)
  @Column
  whatsappId: number;

  @BelongsTo(() => Whatsapp)
  whatsapp: Whatsapp;

  @ForeignKey(() => Queue)
  @Column
  queueId: number;

  @BelongsTo(() => Queue)
  queue: Queue;

  @Default(false)
  @Column
  isBot: boolean;

  @HasMany(() => Message)
  messages: Message[];

  @HasMany(() => TicketTag)
  ticketTags: TicketTag[];

  @BelongsToMany(() => Tag, () => TicketTag)
  tags: Tag[];

  @ForeignKey(() => Company)
  @Column
  companyId: number;

  @BelongsTo(() => Company)
  company: Company;

  @Default(uuidv4())
  @Column
  uuid: string;

  @Default("whatsapp")
  @Column
  channel: string;

  @AllowNull(false)
  @Default(0)
  @Column
  amountUsedBotQueues: number;

  @AllowNull(false)
  @Default(0)
  @Column
  amountUsedBotQueuesNPS: number;

  @BeforeCreate
  static setUUID(ticket: Ticket) {
    ticket.uuid = uuidv4();
  }

  @Default(false)
  @Column
  fromMe: boolean;

  @Default(false)
  @Column
  sendInactiveMessage: boolean;

  @Column
  lgpdSendMessageAt: Date;

  @Column
  lgpdAcceptedAt: Date;

  @Column
  imported: Date;

  @Default(false)
  @Column
  isOutOfHour: boolean;

  @Default(false)
  @Column
  useIntegration: boolean;

  @ForeignKey(() => QueueIntegrations)
  @Column
  integrationId: number;

  @BelongsTo(() => QueueIntegrations)
  queueIntegration: QueueIntegrations;

  @Column
  isActiveDemand: boolean;

  @Column
  typebotSessionId: string;

  @Default(false)
  @Column
  typebotStatus: boolean

  @Column
  typebotSessionTime: Date

  // Data de expiração da janela de 24h (API Oficial WhatsApp Business)
  // Quando o cliente envia uma mensagem, abre-se uma janela de 24h para responder gratuitamente
  @Column
  sessionWindowExpiresAt: Date;

  // Data do último envio da mensagem de renovação de janela 24h
  // Usado para evitar envio duplicado e tracking
  @Column
  sessionWindowRenewalSentAt: Date;

  // Data do último envio de template (API Oficial)
  // Usado para indicar que template foi enviado quando janela 24h está fechada
  @Column
  lastTemplateSentAt: Date;

  // Campos de negócio (pipeline no Kanban): ticket criado manualmente como "deal"
  @Default(false)
  @Column
  isDeal: boolean;

  @Column({ type: DataType.DECIMAL(15, 2) })
  value: number;

  @Column
  dealTitle: string;

  @Column(DataType.TEXT)
  dealDescription: string;

  // Campos de fechamento preenchidos pela tela de fechamento
  // (assunto e resumo) e exibidos no Relatório de Fechamento
  @Column
  closingSubject: string;

  @Column(DataType.TEXT)
  closingSummary: string;

  // Atribuição de anúncio Click-to-WhatsApp (CTWA): gravados quando a
  // mensagem que origina o ticket traz referral.source_type="ad" da Meta.
  // Alimentam o Relatório de Anúncios (/ads-report).
  @Column
  ctwaClid: string;

  @Column
  adId: string;

  @Column
  adHeadline: string;

  // Nomes resolvidos via Marketing API (GET /{adId}) — ver CtwaAttributionService
  @Column
  campaignName: string;

  @Column
  adsetName: string;

  @Column
  adName: string;

  @Column
  adAccountId: string;

  // Evento de conversão já enviado à Conversions API (dedupe)
  @Column
  ctwaConversionSentAt: Date;
}

export default Ticket;
