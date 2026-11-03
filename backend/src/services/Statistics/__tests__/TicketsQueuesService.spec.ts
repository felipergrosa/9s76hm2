import { Op } from "sequelize";

jest.mock("../../../models/Ticket", () => ({
  __esModule: true,
  default: { findAll: jest.fn() }
}));

jest.mock("../../../models/User", () => ({
  __esModule: true,
  default: { findByPk: jest.fn(), findAll: jest.fn() }
}));

jest.mock("../../../models/Queue", () => ({
  __esModule: true,
  default: { count: jest.fn() }
}));

jest.mock("../../../models/UserQueue", () => ({
  __esModule: true,
  default: { findAll: jest.fn() }
}));

jest.mock("../../CompaniesSettings/FindCompanySettingOneService", () => ({
  __esModule: true,
  default: jest.fn().mockResolvedValue([{ enableLGPD: "disabled" }])
}));

jest.mock("../../../helpers/GetUserPersonalTagContactIds", () => ({
  __esModule: true,
  default: jest.fn()
}));

jest.mock("../../../helpers/PermissionAdapter", () => ({
  __esModule: true,
  hasPermissionAsync: jest.fn()
}));

import Ticket from "../../../models/Ticket";
import User from "../../../models/User";
import Queue from "../../../models/Queue";
import UserQueue from "../../../models/UserQueue";
import GetUserPersonalTagContactIds from "../../../helpers/GetUserPersonalTagContactIds";
import { hasPermissionAsync } from "../../../helpers/PermissionAdapter";
import TicketsQueuesService from "../TicketsQueuesService";

const mockedTicket = Ticket.findAll as jest.Mock;
const mockedUser = User.findByPk as jest.Mock;
const mockedUserFindAll = User.findAll as jest.Mock;
const mockedQueue = Queue.count as jest.Mock;
const mockedUserQueue = UserQueue.findAll as jest.Mock;
const mockedWallet = GetUserPersonalTagContactIds as jest.Mock;
const mockedPermission = hasPermissionAsync as jest.Mock;

const makeUser = (overrides: any = {}) => ({
  id: 10,
  profile: "user",
  super: false,
  allTicket: "disable",
  queues: [],
  ...overrides
});

const makeWallet = (overrides: any = {}) => ({
  hasWalletRestriction: false,
  contactIds: [],
  managedUserIds: [],
  excludedUserIds: [],
  supervisorViewMode: "include",
  ...overrides
});

// Extrai todos os Op.or de nível superior/encadeado do where para inspeção
const collectOrBlocks = (where: any): any[] => {
  const blocks: any[] = [];
  const walk = (node: any) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node[Op.or])) blocks.push(node[Op.or]);
    if (Array.isArray(node[Op.and])) node[Op.and].forEach(walk);
  };
  walk(where);
  return blocks;
};

const getActiveTicketsWhere = () => {
  // 1ª chamada a Ticket.findAll é a query de tickets ativos
  return (mockedTicket.mock.calls[0][0] as any).where;
};

describe("TicketsQueuesService — autorização /usersMoments", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedUser.mockResolvedValue(makeUser());
    mockedUserFindAll.mockResolvedValue([]);
    mockedQueue.mockResolvedValue(0);
    mockedUserQueue.mockResolvedValue([]);
    mockedTicket.mockResolvedValue([]);
    mockedWallet.mockResolvedValue(makeWallet());
    mockedPermission.mockResolvedValue(false);
  });

  it("usuário comum SEM carteira: vê apenas próprios tickets e sem dono", async () => {
    await TicketsQueuesService({
      dateStart: "2026-01-01",
      dateEnd: "2026-01-31",
      userId: "10",
      companyId: 1,
      showAll: false
    });

    const orBlocks = collectOrBlocks(getActiveTicketsWhere());
    const visibility = orBlocks.find(b =>
      b.some((c: any) => c && typeof c === "object" && "userId" in c)
    );

    expect(visibility).toBeDefined();
    // Nenhuma condição pode liberar tickets de outros usuários
    expect(visibility).toEqual([{ userId: 10 }, { userId: null }]);
  });

  it("usuário com carteira NÃO vê tickets atribuídos a outros (sem escape por status)", async () => {
    // Usuário com tags pessoais → hasWalletRestriction: antes, tickets
    // pending/lgpd de outro atendente na carteira vazavam via
    // { status: notIn ["open","group"] } e criavam lanes no /moments.
    mockedWallet.mockResolvedValue(
      makeWallet({ hasWalletRestriction: true, contactIds: [50, 60] })
    );

    await TicketsQueuesService({
      dateStart: "2026-01-01",
      dateEnd: "2026-01-31",
      userId: "10",
      companyId: 1,
      showAll: false
    });

    const where = getActiveTicketsWhere();
    const serialized = JSON.stringify(where, (key, value) =>
      typeof value === "symbol" ? value.toString() : value
    );

    // O escape por status foi removido — nenhum bloco pode liberar
    // tickets de outros usuários via status ∉ [open, group]
    expect(serialized).not.toContain("notIn");
    expect(serialized).not.toContain('"group"');
  });

  it("usuário COM tickets.view-all-users vê todos os tickets", async () => {
    mockedPermission.mockImplementation(
      (_u: any, perm: string) => Promise.resolve(perm === "tickets.view-all-users")
    );

    await TicketsQueuesService({
      dateStart: "2026-01-01",
      dateEnd: "2026-01-31",
      userId: "10",
      companyId: 1,
      showAll: false
    });

    const orBlocks = collectOrBlocks(getActiveTicketsWhere());
    const hasUserRestriction = orBlocks.some(b =>
      b.every((c: any) => c && typeof c === "object" && "userId" in c)
    );

    // Nenhum bloco AND de restrição de userId deve existir
    expect(hasUserRestriction).toBe(false);
  });

  it("supervisor include: vê tickets dos gerenciados além dos próprios", async () => {
    mockedWallet.mockResolvedValue(
      makeWallet({ managedUserIds: [20, 30] })
    );

    await TicketsQueuesService({
      dateStart: "2026-01-01",
      dateEnd: "2026-01-31",
      userId: "10",
      companyId: 1,
      showAll: false
    });

    const orBlocks = collectOrBlocks(getActiveTicketsWhere());
    const visibility = orBlocks.find(b =>
      b.some((c: any) => c && typeof c === "object" && "userId" in c)
    );

    expect(visibility).toEqual([
      { userId: 10 },
      { userId: null },
      { userId: { [Op.in]: [20, 30] } }
    ]);
  });

  it("allowedConnectionIds: filtra tickets por whatsappId das conexões permitidas", async () => {
    // Caso da Bruna: sem permissão de ver a conexão "Financeiro" —
    // tickets dessa conexão (mesmo pendentes sem dono) não podem aparecer
    mockedUser.mockResolvedValue(makeUser({ allowedConnectionIds: [1, 2] }));

    await TicketsQueuesService({
      dateStart: "2026-01-01",
      dateEnd: "2026-01-31",
      userId: "10",
      companyId: 1,
      showAll: false
    });

    const where = getActiveTicketsWhere();
    const andBlocks: any[] = Array.isArray(where[Op.and]) ? where[Op.and] : [where];
    const connFilter = andBlocks.find(
      (b: any) => b && typeof b === "object" && "whatsappId" in b
    );

    expect(connFilter).toEqual({ whatsappId: { [Op.in]: [1, 2] } });
  });

  it("supervisor exclude: vê tudo exceto usuários excluídos", async () => {
    mockedWallet.mockResolvedValue(
      makeWallet({
        supervisorViewMode: "exclude",
        excludedUserIds: [99],
        managedUserIds: []
      })
    );

    await TicketsQueuesService({
      dateStart: "2026-01-01",
      dateEnd: "2026-01-31",
      userId: "10",
      companyId: 1,
      showAll: false
    });

    const orBlocks = collectOrBlocks(getActiveTicketsWhere());
    const visibility = orBlocks.find(b =>
      b.some(
        (c: any) =>
          c &&
          typeof c === "object" &&
          c.userId &&
          typeof c.userId === "object" &&
          Op.notIn in c.userId
      )
    );

    expect(visibility).toBeDefined();
  });
});
