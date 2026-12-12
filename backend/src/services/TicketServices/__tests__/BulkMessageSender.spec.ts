jest.mock("../../WbotServices/SendWhatsAppMessage", () => ({
  __esModule: true,
  default: jest.fn()
}));
jest.mock("../../MetaServices/EnsureOfficialSessionWindow", () => ({
  __esModule: true,
  default: jest.fn()
}));
jest.mock("../../MetaServices/SendTemplateToContact", () => ({
  __esModule: true,
  default: jest.fn()
}));
jest.mock("../../MetaServices/GetApprovedTemplates", () => ({
  __esModule: true,
  default: jest.fn()
}));
jest.mock("../../../models/Ticket", () => ({ __esModule: true, default: {} }));

import AppError from "../../../errors/AppError";
import SendWhatsAppMessage from "../../WbotServices/SendWhatsAppMessage";
import EnsureOfficialSessionWindow from "../../MetaServices/EnsureOfficialSessionWindow";
import SendTemplateToContact from "../../MetaServices/SendTemplateToContact";
import GetApprovedTemplates from "../../MetaServices/GetApprovedTemplates";
import { createBulkMessageSender } from "../BulkMessageSender";

const sendText = SendWhatsAppMessage as jest.Mock;
const ensureWindow = EnsureOfficialSessionWindow as jest.Mock;
const sendTemplate = SendTemplateToContact as jest.Mock;

const ticket = (id: number, channelType: string, extra = {}): any => ({
  id,
  contactId: id,
  whatsappId: 1,
  channel: "whatsapp",
  contact: { name: "Ana Lima" },
  whatsapp: { id: 1, channelType },
  ...extra
});

const sender = (extra = {}) =>
  createBulkMessageSender({ companyId: 1, body: "Oi {{name}}", gapMs: () => 0, ...extra });

beforeEach(() => {
  jest.resetAllMocks();
  sendText.mockResolvedValue({});
  ensureWindow.mockResolvedValue(undefined);
  sendTemplate.mockResolvedValue({});
});

describe("Baileys", () => {
  it("envia com as variáveis preenchidas, sem checar janela de 24h", async () => {
    expect(await sender()(ticket(1, "baileys"))).toBe("message");
    expect(sendText.mock.calls[0][0].body).toBe("Oi Ana Lima");
    expect(ensureWindow).not.toHaveBeenCalled();
  });

  it("nunca envia duas mensagens ao mesmo tempo na mesma conexão", async () => {
    let active = 0;
    let peak = 0;
    sendText.mockImplementation(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 5));
      active -= 1;
    });
    const send = sender();
    await Promise.all([1, 2, 3].map(id => send(ticket(id, "baileys"))));
    expect(sendText).toHaveBeenCalledTimes(3);
    expect(peak).toBe(1);
  });

  it("conexão caída falha uma vez e não tenta os demais tickets", async () => {
    sendText.mockRejectedValue(new Error("ERR_WAPP_NOT_INITIALIZED"));
    const send = sender();
    const results = await Promise.allSettled(
      [1, 2, 3].map(id => send(ticket(id, "baileys")))
    );
    expect(results.every(r => r.status === "rejected")).toBe(true);
    expect(sendText).toHaveBeenCalledTimes(1);
  });

  it("falha em um contato não interrompe os próximos", async () => {
    sendText.mockRejectedValueOnce(new AppError("ERR_SENDING_WAPP_MSG"));
    const send = sender();
    const results = await Promise.allSettled(
      [1, 2].map(id => send(ticket(id, "baileys")))
    );
    expect(results.map(r => r.status)).toEqual(["rejected", "fulfilled"]);
  });
});

describe("API Oficial", () => {
  it("dentro da janela envia a mensagem", async () => {
    expect(await sender()(ticket(1, "official"))).toBe("message");
    expect(sendTemplate).not.toHaveBeenCalled();
  });

  it("fora da janela e sem template devolve erro e não envia", async () => {
    ensureWindow.mockRejectedValue(new AppError("janela"));
    await expect(sender()(ticket(1, "official"))).rejects.toMatchObject({
      message: expect.stringContaining("24h")
    });
    expect(sendText).not.toHaveBeenCalled();
  });

  it("fora da janela usa o template da conexão, no próprio ticket", async () => {
    ensureWindow.mockRejectedValue(new AppError("janela"));
    const send = sender({ windowTemplates: { "1": { templateName: "retorno" } } });
    expect(await send(ticket(7, "official"))).toBe("template");
    expect(sendTemplate.mock.calls[0][0]).toMatchObject({
      templateName: "retorno",
      ticketId: 7,
      userId: null
    });
    expect(sendText).not.toHaveBeenCalled();
  });

  it("recusa no servidor template fora da lista permitida da conexão", async () => {
    ensureWindow.mockRejectedValue(new AppError("janela"));
    (GetApprovedTemplates as jest.Mock).mockResolvedValue([
      { id: "10", name: "retorno", language: "pt_BR" },
      { id: "20", name: "promo", language: "pt_BR" }
    ]);
    const whatsapp = { id: 1, channelType: "official", allowedTemplates: ["10"] };

    const blocked = sender({ windowTemplates: { "1": { templateName: "promo" } } });
    await expect(blocked(ticket(1, "official", { whatsapp }))).rejects.toMatchObject({
      statusCode: 403
    });
    expect(sendTemplate).not.toHaveBeenCalled();

    const allowed = sender({ windowTemplates: { "1": { templateName: "retorno" } } });
    expect(await allowed(ticket(1, "official", { whatsapp }))).toBe("template");
    expect(await allowed(ticket(2, "official", { whatsapp }))).toBe("template");
    expect(GetApprovedTemplates).toHaveBeenCalledTimes(2); // uma por lote
  });

  it("falha real na checagem não vira envio de template pago", async () => {
    ensureWindow.mockRejectedValue(new Error("db fora"));
    const send = sender({ windowTemplates: { "1": { templateName: "retorno" } } });
    await expect(send(ticket(1, "official"))).rejects.toThrow("db fora");
    expect(sendTemplate).not.toHaveBeenCalled();
  });
});

it("envia uma vez só para contato com vários tickets e recusa outros canais", async () => {
  const send = sender();
  expect(await send(ticket(1, "baileys"))).toBe("message");
  expect(await send(ticket(2, "baileys", { contactId: 1 }))).toBe("duplicate");
  await expect(send(ticket(3, "baileys", { channel: "facebook" }))).rejects.toMatchObject({
    message: expect.stringContaining("facebook")
  });
  expect(sendText).toHaveBeenCalledTimes(1);
});
