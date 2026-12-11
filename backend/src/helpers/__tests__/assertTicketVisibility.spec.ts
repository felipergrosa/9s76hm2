jest.mock("../GetUserPersonalTagContactIds", () => ({
  __esModule: true,
  default: jest.fn()
}));

jest.mock("../PermissionAdapter", () => ({
  __esModule: true,
  hasPermissionAsync: jest.fn()
}));

jest.mock("../../models/User", () => ({
  __esModule: true,
  default: { findAll: jest.fn() }
}));

jest.mock("../../models/ContactTag", () => ({
  __esModule: true,
  default: { findAll: jest.fn() }
}));

jest.mock("../../models/Tag", () => ({
  __esModule: true,
  default: { findOne: jest.fn() }
}));

jest.mock("../../utils/serviceCache", () => ({
  __esModule: true,
  withCache: jest.fn((_key: string, fn: () => Promise<any>) => fn())
}));

import assertTicketVisibility from "../assertTicketVisibility";
import GetUserPersonalTagContactIds from "../GetUserPersonalTagContactIds";
import { hasPermissionAsync } from "../PermissionAdapter";
import ContactTag from "../../models/ContactTag";
import Tag from "../../models/Tag";

const mockedWallet = GetUserPersonalTagContactIds as jest.Mock;
const mockedHasPerm = hasPermissionAsync as jest.Mock;
const mockedContactTag = ContactTag.findAll as jest.Mock;
const mockedTag = Tag.findOne as jest.Mock;

const makeUser = (overrides: any = {}) =>
  ({
    id: 3,
    profile: "user",
    super: false,
    allowedConnectionIds: [25],
    allowedContactTags: [53],
    ...overrides
  } as any);

const makeTicket = (overrides: any = {}) =>
  ({
    id: 100,
    contactId: 900,
    userId: null,
    whatsappId: 25,
    status: "pending",
    ...overrides
  } as any);

describe("assertTicketVisibility — carteira vs leads novos", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedHasPerm.mockResolvedValue(false);
    mockedWallet.mockResolvedValue({
      hasWalletRestriction: true,
      contactIds: [111],
      managedUserIds: [],
      excludedUserIds: [],
      supervisorViewMode: "include"
    });
  });

  it("permite lead novo sem dono e sem nenhuma tag (sem carteira)", async () => {
    mockedContactTag.mockResolvedValue([]);

    await expect(
      assertTicketVisibility(makeTicket(), makeUser(), 1)
    ).resolves.toBeUndefined();
  });

  it("permite lead novo sem dono que só tem tags normais/sistema (##CLIENTES), sem tag pessoal #", async () => {
    mockedContactTag.mockResolvedValue([{ tagId: 1 }]);
    mockedTag.mockResolvedValue(null);

    await expect(
      assertTicketVisibility(makeTicket(), makeUser(), 1)
    ).resolves.toBeUndefined();
  });

  it("bloqueia (403) contato sem dono que já possui tag pessoal # de outra carteira", async () => {
    mockedContactTag.mockResolvedValue([{ tagId: 52 }]);
    mockedTag.mockResolvedValue({ id: 52 });

    await expect(
      assertTicketVisibility(makeTicket(), makeUser(), 1)
    ).rejects.toMatchObject({ statusCode: 403, message: "FORBIDDEN_TICKET_ACCESS" });
  });

  it("permite contato sem dono que já está na carteira do próprio usuário", async () => {
    await expect(
      assertTicketVisibility(makeTicket({ contactId: 111 }), makeUser(), 1)
    ).resolves.toBeUndefined();
    expect(mockedContactTag).not.toHaveBeenCalled();
  });
});
