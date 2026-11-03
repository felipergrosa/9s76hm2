/**
 * Regra de acesso por conexão (espelha o filtro de ListTicketsService):
 * - super → todas as conexões
 * - allowedConnectionIds vazio/nulo → todas (sem restrição configurada)
 * - caso contrário → whatsappId precisa estar na lista
 * - whatsappId nulo (ticket sem conexão) → sempre acessível
 * - usuário nulo → fail-closed
 */
const userCanAccessConnection = (
  user:
    | { super?: boolean; allowedConnectionIds?: number[] | null }
    | null
    | undefined,
  whatsappId: number | null | undefined
): boolean => {
  if (!whatsappId) return true;
  if (!user) return false;
  if (user.super === true) return true;
  const allowed = user.allowedConnectionIds || [];
  return allowed.length === 0 || allowed.includes(Number(whatsappId));
};

export default userCanAccessConnection;
