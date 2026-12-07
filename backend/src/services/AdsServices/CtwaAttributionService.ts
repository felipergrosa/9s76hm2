import { Op } from "sequelize";
import Ticket from "../../models/Ticket";
import Whatsapp from "../../models/Whatsapp";
import Tag from "../../models/Tag";
import TicketTag from "../../models/TicketTag";
import cacheLayer from "../../libs/cache";
import logger from "../../utils/logger";
import {
  getMetaAxiosClient,
  extractMetaError
} from "../MetaServices/metaApiClient";

/**
 * Atribuição de anúncios Click-to-WhatsApp (CTWA) — ponta a ponta:
 *
 * 1. Captura: API oficial (referral no webhook) e Baileys
 *    (contextInfo.externalAdReply) gravam ctwaClid/adId/adHeadline no ticket.
 * 2. Enriquecimento: Marketing API resolve adId → campanha/conjunto/anúncio,
 *    grava no ticket e aplica a etiqueta "Campanha / Conjunto / Anúncio".
 * 3. Conversão: job periódico envia tickets fechados para a Conversions API
 *    for Business Messaging (dataset da WABA) — só conexões oficiais.
 */

// IDs da Graph API são numéricos — valida antes de usar como segmento de URL
const GRAPH_ID = /^\d{1,32}$/;

export interface CtwaAttribution {
  ctwaClid: string | null;
  adId: string | null;
  adHeadline: string | null;
}

// Baileys: o anúncio vem em contextInfo.externalAdReply de qualquer tipo de
// mensagem (texto, imagem, vídeo...). normalizeMessageContent já desembrulha
// ephemeral/viewOnce antes de chegar aqui.
export const extractBaileysCtwa = (content: any): CtwaAttribution | null => {
  if (!content || typeof content !== "object") return null;

  for (const value of Object.values(content)) {
    const ext = (value as any)?.contextInfo?.externalAdReply;
    if (!ext) continue;

    const isAd = String(ext.sourceType || "").toLowerCase() === "ad";
    const ctwaClid = ext.ctwaClid ? String(ext.ctwaClid) : null;
    // sourceId vem da mensagem do contato (forjável): só ID numérico da Graph
    const rawId = String(ext.sourceId || "");
    const adId = isAd && GRAPH_ID.test(rawId) ? rawId : null;

    // Link preview comum também usa externalAdReply — sem clid/ad, ignora
    if (!ctwaClid && !adId) return null;

    return {
      ctwaClid,
      adId,
      adHeadline: ext.title ? String(ext.title) : null
    };
  }

  return null;
};

// Token com acesso à Marketing API: a conexão oficial da empresa (token do
// Embedded Signup / System User). Precisa de ads_read para resolver nomes e
// gasto; sem a permissão a Meta devolve erro e o enriquecimento é pulado.
// ponytail: usa a primeira conexão oficial da empresa; se uma empresa tiver
// várias contas de anúncio em BMs diferentes, criar token por empresa.
const findAdsWhatsapp = async (companyId: number): Promise<Whatsapp | null> =>
  Whatsapp.findOne({
    where: {
      companyId,
      channelType: "official",
      wabaAccessToken: { [Op.ne]: null },
      wabaBusinessAccountId: { [Op.ne]: null }
    },
    order: [["id", "ASC"]]
  });

const TAG_COLOR = "#3598dc";

const applyAdTag = async (ticket: Ticket, label: string): Promise<void> => {
  // Tag.name é VARCHAR(255)
  const name = label.slice(0, 255);
  const [tag] = await Tag.findOrCreate({
    where: { name, companyId: ticket.companyId, kanban: 0 },
    defaults: { name, companyId: ticket.companyId, kanban: 0, color: TAG_COLOR } as any
  });
  await TicketTag.findOrCreate({
    where: { ticketId: ticket.id, tagId: tag.id },
    defaults: { ticketId: ticket.id, tagId: tag.id, companyId: ticket.companyId } as any
  });
};

/**
 * Resolve adId → campanha/conjunto/anúncio e aplica a etiqueta.
 * Reaproveita nomes de outro ticket com o mesmo anúncio antes de chamar a Meta.
 * Nunca lança: falha aqui não pode afetar o atendimento.
 */
export const enrichCtwaTicket = async (ticket: Ticket): Promise<void> => {
  // Guarda única para webhook e Baileys: adId vira path na Graph com o token da empresa
  if (!ticket?.adId || !GRAPH_ID.test(ticket.adId)) return;

  try {
    let names: Partial<Ticket> | null = null;

    const known = await Ticket.findOne({
      where: {
        companyId: ticket.companyId,
        adId: ticket.adId,
        campaignName: { [Op.ne]: null }
      },
      attributes: ["campaignName", "adsetName", "adName", "adAccountId"]
    });

    if (known) {
      names = {
        campaignName: known.campaignName,
        adsetName: known.adsetName,
        adName: known.adName,
        adAccountId: known.adAccountId
      };
    } else {
      const whatsapp = await findAdsWhatsapp(ticket.companyId);
      if (!whatsapp) return;

      const client = getMetaAxiosClient(whatsapp);
      const { data } = await client.get(`/${ticket.adId}`, {
        params: { fields: "name,account_id,adset{name},campaign{name}" }
      });

      names = {
        campaignName: data?.campaign?.name || null,
        adsetName: data?.adset?.name || null,
        adName: data?.name || null,
        adAccountId: data?.account_id ? String(data.account_id) : null
      };
    }

    if (!names?.campaignName) return;

    await ticket.update(names);

    const label = [names.campaignName, names.adsetName, names.adName]
      .filter(Boolean)
      .join(" / ");
    await applyAdTag(ticket, label);

    logger.info(`[CTWA] Ticket ${ticket.id} atribuído a "${label}"`);
  } catch (err: any) {
    logger.warn(
      `[CTWA] Não foi possível resolver o anúncio ${ticket.adId} (ticket ${ticket.id}): ${extractMetaError(err).message}`
    );
  }
};

/**
 * Grava a atribuição no ticket (first-touch: não sobrescreve) e dispara o
 * enriquecimento em segundo plano. Nunca lança.
 */
export const persistCtwaAttribution = async (
  ticket: Ticket,
  attribution: CtwaAttribution | null
): Promise<void> => {
  if (!attribution || !ticket || ticket.ctwaClid || ticket.adId) return;

  try {
    await ticket.update({
      ctwaClid: attribution.ctwaClid,
      adId: attribution.adId,
      adHeadline: attribution.adHeadline
    });
    logger.info(
      `[CTWA] Atribuição gravada no ticket ${ticket.id}: adId=${attribution.adId}`
    );
  } catch (err: any) {
    logger.warn(`[CTWA] Erro ao gravar atribuição no ticket ${ticket.id}: ${err.message}`);
    return;
  }

  // Sem await: Graph API lenta não segura o processamento da mensagem
  enrichCtwaTicket(ticket);
};

/**
 * Gasto por anúncio no período (Marketing API /insights, level=ad), uma
 * chamada por conta de anúncio. Retorna mapa adId → spend (na moeda da conta).
 * Sem token/permissão retorna mapa vazio.
 */
export const fetchAdSpend = async (
  companyId: number,
  accountIds: string[],
  startDate?: string,
  endDate?: string
): Promise<Map<string, number>> => {
  const spend = new Map<string, number>();
  if (!accountIds.length) return spend;

  const whatsapp = await findAdsWhatsapp(companyId);
  if (!whatsapp) return spend;

  const client = getMetaAxiosClient(whatsapp);
  const params: Record<string, string> = {
    level: "ad",
    fields: "ad_id,spend",
    limit: "500"
  };
  if (startDate && endDate) {
    params.time_range = JSON.stringify({ since: startDate, until: endDate });
  } else {
    params.date_preset = "maximum";
  }

  for (const accountId of accountIds.filter((id) => GRAPH_ID.test(id))) {
    try {
      let url: string | null = `/act_${accountId}/insights`;
      let query: Record<string, string> | undefined = params;
      while (url) {
        const { data } = await client.get(url, { params: query });
        for (const row of data?.data || []) {
          spend.set(String(row.ad_id), Number(row.spend || 0));
        }
        // paging.next já traz todos os parâmetros
        url = data?.paging?.next || null;
        query = undefined;
      }
    } catch (err: any) {
      logger.warn(
        `[CTWA] Falha ao buscar gasto da conta ${accountId}: ${extractMetaError(err).message}`
      );
    }
  }

  return spend;
};

// Dataset (pixel) da WABA: POST cria ou devolve o existente. Cache 30 dias.
const getDatasetId = async (whatsapp: Whatsapp): Promise<string> => {
  const key = `ctwa:dataset:${whatsapp.wabaBusinessAccountId}`;
  const cached = await cacheLayer.get(key);
  if (cached) return cached;

  const client = getMetaAxiosClient(whatsapp);
  const { data } = await client.post(
    `/${whatsapp.wabaBusinessAccountId}/dataset`
  );
  const datasetId = String(data?.id || "");
  if (!datasetId) throw new Error("Meta não retornou dataset_id");

  await cacheLayer.set(key, datasetId, "EX", 60 * 60 * 24 * 30);
  return datasetId;
};

// Evento enviado por ticket fechado: venda com valor quando o ticket tem
// valor de negócio (Kanban), senão lead qualificado.
export const buildConversionEvent = (ticket: Ticket, wabaId: string) => {
  const value = Number(ticket.value || 0);
  return {
    event_name: value > 0 ? "Purchase" : "LeadSubmitted",
    event_time: Math.floor(new Date(ticket.updatedAt).getTime() / 1000),
    action_source: "business_messaging",
    messaging_channel: "whatsapp",
    user_data: {
      whatsapp_business_account_id: wabaId,
      ctwa_clid: ticket.ctwaClid
    },
    ...(value > 0 && { custom_data: { currency: "BRL", value } })
  };
};

/**
 * Job: envia à Conversions API os tickets CTWA fechados ainda não enviados.
 * Varre via job (e não no fechamento) porque o ticket fecha por vários
 * caminhos (manual, NPS, auto-close, transferência).
 * Requer whatsapp_business_manage_events no token da conexão oficial.
 */
export const sendPendingCtwaConversions = async (): Promise<number> => {
  // ponytail: só últimos 7 dias — evita disparar o histórico inteiro no
  // primeiro deploy; ticket que falha por falta de permissão é retentado
  // a cada execução até sair da janela.
  const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

  const tickets = await Ticket.findAll({
    where: {
      status: "closed",
      ctwaClid: { [Op.ne]: null },
      ctwaConversionSentAt: null,
      updatedAt: { [Op.gte]: since }
    },
    include: [
      {
        model: Whatsapp,
        as: "whatsapp",
        required: true,
        where: {
          channelType: "official",
          wabaAccessToken: { [Op.ne]: null },
          wabaBusinessAccountId: { [Op.ne]: null }
        }
      }
    ],
    limit: 100
  });

  let sent = 0;
  for (const ticket of tickets) {
    try {
      const { whatsapp } = ticket;
      const datasetId = await getDatasetId(whatsapp);
      await getMetaAxiosClient(whatsapp).post(`/${datasetId}/events`, {
        data: [buildConversionEvent(ticket, whatsapp.wabaBusinessAccountId)]
      });
      await ticket.update({ ctwaConversionSentAt: new Date() });
      sent += 1;
    } catch (err: any) {
      logger.warn(
        `[CTWA] Falha ao enviar conversão do ticket ${ticket.id}: ${extractMetaError(err).message}`
      );
    }
  }

  return sent;
};
