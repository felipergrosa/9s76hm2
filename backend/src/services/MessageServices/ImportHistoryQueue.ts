import Queue from "bull";
import ImportContactHistoryService from "./ImportContactHistoryService";
import logger from "../../utils/logger";
import { getWbotLockOwner, getCurrentInstanceId } from "../../libs/wbotMutex";

// Configuração Redis: mesmo contrato de queues.ts — prioriza REDIS_URI e
// cai para IO_REDIS_* (legado) quando ausente. Sem isso a fila apontava para
// localhost em ambientes onde só REDIS_URI existe, e os jobs nunca processavam.
const redisConfig = process.env.REDIS_URI
  ? process.env.REDIS_URI
  : {
    host: process.env.IO_REDIS_SERVER || "127.0.0.1",
    port: Number(process.env.IO_REDIS_PORT) || 6379,
    password: process.env.IO_REDIS_PASSWORD || undefined,
    db: Number(process.env.IO_REDIS_DB_SESSION) || 3
  };

interface ImportHistoryJob {
  ticketId: number;
  companyId: number;
  periodMonths: number;
  downloadMedia?: boolean;
  requestedBy: "lazy_open" | "manual_resync" | "manual_import" | "auto_sync" | "sync_full_history";
  deferredCount?: number;
  whatsappId?: number;
  ownerId?: string;
}

const MAX_DEFERRED_ATTEMPTS = 6;
const DEFER_DELAY_MS = 15000;

const shouldDeferImport = (result: any): boolean => {
  const reason = String(result?.reason || "");
  return ["SESSION_RECONNECTING", "SESSION_NOT_READY", "SESSION_UNSTABLE", "RATE_LIMITED", "SESSION_NOT_OWNED"].includes(reason);
};

/**
 * Multi-instância (PM2 cluster): só a instância que detém o lock Redis da
 * sessão tem o socket Baileys + dataMessages + history handlers em memória.
 * Jobs nomeados `import-${ownerId}` só são consumidos pelo dono — evita
 * que ~(N-1)/N dos imports morram em SESSION_NOT_READY.
 */
const INSTANCE_JOB_NAME = `import-${getCurrentInstanceId()}`;

const resolveJobRouting = async (params: ImportHistoryJob): Promise<{ jobName: string; ownerId?: string }> => {
  let whatsappId = params.whatsappId;
  if (!whatsappId) {
    try {
      const Ticket = require("../../models/Ticket").default;
      const t = await Ticket.findByPk(params.ticketId, { attributes: ["whatsappId"] });
      whatsappId = t?.whatsappId;
    } catch { }
  }
  if (!whatsappId) return { jobName: "import" };
  params.whatsappId = whatsappId;

  const ownerId = await getWbotLockOwner(whatsappId).catch(() => null);
  if (ownerId && ownerId !== getCurrentInstanceId()) {
    params.ownerId = ownerId;
    return { jobName: `import-${ownerId}`, ownerId };
  }
  delete params.ownerId;
  return { jobName: "import" };
};

/**
 * Queue assíncrona para importação de histórico de mensagens
 * 
 * Benefícios:
 * - Não bloqueia requisições HTTP
 * - Retry automático em caso de falha
 * - Isolamento de falhas
 * - Monitoramento via Bull Board
 * - Concorrência controlada
 */
export const importHistoryQueue = new Queue<ImportHistoryJob>(
  "ImportHistory",
  {
    redis: redisConfig,
    defaultJobOptions: {
      attempts: 2,
      backoff: {
        type: "exponential",
        delay: 5000
      },
      removeOnComplete: 100, // Mantém últimos 100 jobs completos
      removeOnFail: 50, // Mantém últimas 50 falhas para análise (evita bloat no Redis)
      timeout: 300000 // 5 minutos máximo por job
    }
  }
);

/**
 * Worker assíncrono que processa jobs de importação
 */
const processImportJob = async (job: any) => {
  const { ticketId, companyId, periodMonths, downloadMedia = false, requestedBy, deferredCount = 0 } = job.data;
  
  logger.info(
    `[ImportHistoryQueue] Processando job ${job.id}: ` +
    `ticket=${ticketId}, period=${periodMonths}, ` +
    `downloadMedia=${downloadMedia}, requestedBy=${requestedBy}, deferredCount=${deferredCount}`
  );
  
  try {
    // Atualizar progresso do job
    await job.progress(10);
    
    // Executar importação
    const result = await ImportContactHistoryService({
      ticketId,
      companyId,
      periodMonths,
      downloadMedia
    });

    if (shouldDeferImport(result)) {
      const nextDeferredCount = deferredCount + 1;

      if (nextDeferredCount > MAX_DEFERRED_ATTEMPTS) {
        logger.warn(
          `[ImportHistoryQueue] Job ${job.id} excedeu limite de adiamentos: ` +
          `ticket=${ticketId}, reason=${result.reason}, deferredCount=${deferredCount}`
        );

        return {
          synced: 0,
          skipped: true,
          reason: `Import adiado em excesso: ${result.reason}`
        };
      }

      const deferJob: ImportHistoryJob = {
        ticketId,
        companyId,
        periodMonths,
        downloadMedia,
        requestedBy,
        deferredCount: nextDeferredCount,
        whatsappId: job.data.whatsappId
      };
      const { jobName } = await resolveJobRouting(deferJob);
      await importHistoryQueue.add(jobName, deferJob, {
        delay: DEFER_DELAY_MS,
        jobId: `import-${ticketId}-deferred-${Date.now()}`,
        priority: requestedBy === "manual_import" ? 1 : 5
      });

      logger.warn(
        `[ImportHistoryQueue] Job ${job.id} adiado por sessão instável: ` +
        `ticket=${ticketId}, reason=${result.reason}, nextDeferredCount=${nextDeferredCount}, delayMs=${DEFER_DELAY_MS}`
      );

      await job.progress(100);
      return {
        synced: 0,
        skipped: true,
        deferred: true,
        reason: result.reason
      };
    }
    
    await job.progress(100);
    
    logger.info(
      `[ImportHistoryQueue] Job ${job.id} concluído: ` +
      `synced=${result.synced}, skipped=${result.skipped}`
    );
    
    return result;
    
  } catch (error) {
    logger.error(
      `[ImportHistoryQueue] Job ${job.id} falhou: ${(error as Error)?.message}`
    );
    throw error; // Re-throw para acionar retry
  }
};

importHistoryQueue.process(processImportJob);
// Processador extra para jobs roteados a ESTA instância (dona do lock)
importHistoryQueue.process(INSTANCE_JOB_NAME, processImportJob);

/**
 * Event listeners para monitoramento
 */
importHistoryQueue.on("completed", (job, result) => {
  logger.info(
    `[ImportHistoryQueue] Job ${job.id} completed: ` +
    `${result.synced} mensagens sincronizadas`
  );
});

importHistoryQueue.on("failed", (job, err) => {
  logger.error(
    `[ImportHistoryQueue] Job ${job?.id} failed após ${job?.attemptsMade} tentativas: ` +
    `${err.message}`
  );
});

importHistoryQueue.on("stalled", (job) => {
  logger.warn(
    `[ImportHistoryQueue] Job ${job.id} travado (processando há mais de 30s sem progresso)`
  );
});

/**
 * Helper para adicionar job de importação à queue.
 * 
 * Dedup por ticket: se já existe job ativo/aguardando para o mesmo ticketId,
 * retorna o job existente em vez de empilhar um duplicado — cobre lazy_open,
 * cliques repetidos e sync_full_history no mesmo ticket.
 */
export const queueImportHistory = async (params: ImportHistoryJob): Promise<string> => {
  const jobId = `import-${params.ticketId}`;

  const existing = await importHistoryQueue.getJob(jobId);
  if (existing) {
    const state = await existing.getState();
    if (["waiting", "active", "delayed", "paused"].includes(state)) {
      logger.info(
        `[ImportHistoryQueue] Job dedup: já existe ${jobId} em estado ${state} ` +
        `(ticket=${params.ticketId}, requestedBy=${params.requestedBy})`
      );
      return existing.id.toString();
    }
    // Estado terminal (completed/failed/stalled): remover para permitir re-add
    try {
      await existing.remove();
    } catch { }
  }

  // Roteamento multi-instância: nomear o job para a instância dona do lock
  const { jobName } = await resolveJobRouting(params);
  const job = await importHistoryQueue.add(jobName, params, {
    jobId,
    priority: params.requestedBy === "manual_import" ? 1 : 5 // Manual tem prioridade
  });
  
  logger.info(
    `[ImportHistoryQueue] Job ${job.id} adicionado à queue: ` +
    `ticket=${params.ticketId}, period=${params.periodMonths}`
  );
  
  return job.id.toString();
};

/**
 * Helper para verificar status de um job
 */
export const getImportJobStatus = async (jobId: string) => {
  const job = await importHistoryQueue.getJob(jobId);
  
  if (!job) {
    return { status: "not_found" };
  }
  
  const state = await job.getState();
  const progress = job.progress();
  
  return {
    status: state,
    progress,
    data: job.data,
    attemptsMade: job.attemptsMade,
    finishedOn: job.finishedOn,
    failedReason: job.failedReason
  };
};

/**
 * Helper para limpar jobs antigos (manutenção)
 */
export const cleanOldImportJobs = async (olderThanHours: number = 24) => {
  const grace = olderThanHours * 60 * 60 * 1000;
  
  await importHistoryQueue.clean(grace, "completed");
  await importHistoryQueue.clean(grace * 7, "failed"); // Mantém falhas por 7x mais tempo
  
  logger.info(`[ImportHistoryQueue] Limpeza de jobs antigos concluída (>${olderThanHours}h)`);
};

// Manutenção periódica (a cada 10 min): limpa mutexes de fetch inativos e
// jobs antigos da fila. unref() evita segurar o event loop em scripts CLI.
setInterval(() => {
  try {
    const { cleanupInactiveMutexes } = require("../../libs/fetchHistoryMutex");
    cleanupInactiveMutexes();
  } catch { }
  cleanOldImportJobs(24).catch(() => { });

  // Reaper multi-instância: jobs nomeados para um owner cujo lock mudou
  // (instância morta, sessão migrada) voltam para a fila genérica.
  (async () => {
    try {
      const jobs = await importHistoryQueue.getJobs(["waiting", "delayed"], 0, 500);
      for (const job of jobs) {
        const ownerId = (job as any)?.data?.ownerId;
        const whatsappId = (job as any)?.data?.whatsappId;
        if (!ownerId || !whatsappId) continue;
        const current = await getWbotLockOwner(whatsappId).catch(() => null);
        if (current !== ownerId) {
          try {
            const { ownerId: _o, ...rest } = (job as any).data;
            await job.remove();
            await importHistoryQueue.add("import", rest, { priority: 5 });
            logger.info(`[ImportHistoryQueue] Job ${job.id} reclamado: owner ${ownerId} → ${current || "livre"}`);
          } catch { }
        }
      }
    } catch { }
  })();
}, 10 * 60 * 1000).unref?.();

export default importHistoryQueue;
