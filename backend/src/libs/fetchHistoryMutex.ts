import { Mutex, MutexInterface, withTimeout } from 'async-mutex';
import logger from '../utils/logger';

/**
 * fetchHistoryMutex - Gerenciamento de Mutex e Rate Limiting para fetchMessageHistory
 * 
 * Problema: Múltiplas chamadas concorrentes a fetchMessageHistory na MESMA conexão WhatsApp
 * corrompem o websocket, causando xml-not-well-formed.
 * 
 * Solução:
 * 1. Mutex por whatsappId - Serializa fetches da mesma conexão
 * 2. Rate limiting - aguarda o cooldown de 5s DENTRO do mutex em vez de falhar
 * 3. Permite fetches paralelos de conexões diferentes
 * 4. Timeout na aquisição do mutex — evita request presa para sempre
 */

// Mutex por whatsappId
const fetchMutexes = new Map<number, MutexInterface>();

// Rate limiting: último timestamp de fetch por whatsappId
const lastFetchTime = new Map<number, number>();

// Configurações
const FETCH_COOLDOWN_MS = 5000; // 5 segundos entre fetches da mesma conexão
const MUTEX_TIMEOUT_MS = 60000; // 1 minuto timeout no mutex

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Obtém ou cria o Mutex para um whatsappId.
 * O mutex é embrulhado com timeout: um detentor travado não segura a fila
 * de adquirentes para sempre.
 */
function getFetchMutex(whatsappId: number): MutexInterface {
  if (!fetchMutexes.has(whatsappId)) {
    fetchMutexes.set(whatsappId, withTimeout(new Mutex(), MUTEX_TIMEOUT_MS));
    logger.debug(`[FetchMutex] Mutex criado para whatsappId=${whatsappId}`);
  }
  return fetchMutexes.get(whatsappId)!;
}

/**
 * Tempo restante de cooldown para a próxima chamada de fetch (0 = liberado)
 */
function cooldownRemainingMs(whatsappId: number): number {
  const last = lastFetchTime.get(whatsappId) || 0;
  const remaining = FETCH_COOLDOWN_MS - (Date.now() - last);
  return Math.max(0, remaining);
}

/**
 * Atualiza o timestamp do último fetch
 */
function updateFetchTime(whatsappId: number): void {
  lastFetchTime.set(whatsappId, Date.now());
}

/**
 * Adquire lock para fetchMessageHistory com proteção de rate limiting
 * 
 * Retorna uma função de release que DEVE ser chamada no finally
 * 
 * Comportamento: dentro do mutex, aguarda o restante do cooldown (≤5s) em
 * vez de falhar — jobs subsequentes simplesmente esperam a vez.
 * 
 * @throws Error se o mutex não for adquirido em MUTEX_TIMEOUT_MS
 */
export const acquireFetchLock = async (whatsappId: number, caller: string = 'unknown'): Promise<() => void> => {
  const mutex = getFetchMutex(whatsappId);
  
  logger.info(`[FetchMutex] ${caller} tentando adquirir lock para whatsappId=${whatsappId}`);
  
  // PRIMEIRO: Adquirir o mutex para serializar todas as verificações
  let release: () => void;
  
  try {
    release = await mutex.acquire();
  } catch (err: any) {
    logger.error(`[FetchMutex] Erro ao adquirir mutex para whatsappId=${whatsappId}: ${err?.message}`);
    throw new Error(`Timeout ao aguardar lock para buscar histórico`);
  }
  
  try {
    // DEPOIS: Aguardar cooldown dentro do mutex (agora seguro pois estamos
    // dentro dele) — substitui o antigo comportamento de falhar com "Rate limit"
    const remaining = cooldownRemainingMs(whatsappId);
    if (remaining > 0) {
      logger.info(`[FetchMutex] ${caller} aguardando cooldown de ${Math.ceil(remaining / 1000)}s para whatsappId=${whatsappId}`);
      await sleep(remaining);
    }
  
    // Atualizar timestamp ANTES de liberar o mutex
    updateFetchTime(whatsappId);
  } catch (err: any) {
    release();
    throw err;
  }
  
  logger.info(`[FetchMutex] ${caller} adquiriu lock para whatsappId=${whatsappId}`);
  
  // Retornar função de release
  return () => {
    release();
    logger.info(`[FetchMutex] ${caller} liberou lock para whatsappId=${whatsappId}`);
  };
};

/**
 * Executa uma operação de fetch com proteção de mutex e rate limiting
 * 
 * Uso:
 * ```typescript
 * const result = await executeFetchWithLock(whatsappId, 'SyncChatHistory', async () => {
 *   await wbot.fetchMessageHistory(count, key, timestamp);
 *   return result;
 * });
 * ```
 */
export const executeFetchWithLock = async <T>(
  whatsappId: number,
  caller: string,
  operation: () => Promise<T>
): Promise<T> => {
  const releaseLock = await acquireFetchLock(whatsappId, caller);
  
  try {
    const result = await operation();
    return result;
  } finally {
    releaseLock();
  }
};

/**
 * Limpa o estado de mutex/rate-limit de uma sessão (chamado no removeWbot)
 */
export const cleanupFetchLock = (whatsappId: number): void => {
  fetchMutexes.delete(whatsappId);
  lastFetchTime.delete(whatsappId);
  logger.debug(`[FetchMutex] Estado limpo para whatsappId=${whatsappId}`);
};

/**
 * Obtém estatísticas dos mutexes ativos
 */
export const getFetchMutexStats = () => {
  return {
    activeMutexes: fetchMutexes.size,
    whatsappIds: Array.from(fetchMutexes.keys()),
    lastFetchTimes: Array.from(lastFetchTime.entries()).map(([id, time]) => ({
      whatsappId: id,
      lastFetch: new Date(time).toISOString(),
      elapsedMs: Date.now() - time
    }))
  };
};

/**
 * Limpa mutexes inativos (cleanup periódico)
 */
export const cleanupInactiveMutexes = () => {
  const now = Date.now();
  const INACTIVE_THRESHOLD = 600000; // 10 minutos
  
  let cleaned = 0;
  
  for (const [whatsappId, lastTime] of lastFetchTime.entries()) {
    if (now - lastTime > INACTIVE_THRESHOLD) {
      fetchMutexes.delete(whatsappId);
      lastFetchTime.delete(whatsappId);
      cleaned++;
      logger.debug(`[FetchMutex] Mutex limpo para whatsappId=${whatsappId} (inativo por ${Math.floor((now - lastTime) / 1000)}s)`);
    }
  }
  
  if (cleaned > 0) {
    logger.info(`[FetchMutex] Cleanup: ${cleaned} mutexes inativos removidos`);
  }
  
  return cleaned;
};
