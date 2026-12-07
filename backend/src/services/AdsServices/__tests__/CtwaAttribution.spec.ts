// Mocks: o service importa models/cache/axios, mas as funções testadas são puras
jest.mock("axios", () => ({ __esModule: true, default: { create: jest.fn() } }));
jest.mock("../../../libs/cache", () => ({ __esModule: true, default: {} }));
jest.mock("../../../models/Ticket", () => ({ __esModule: true, default: {} }));
jest.mock("../../../models/Whatsapp", () => ({ __esModule: true, default: {} }));
jest.mock("../../../models/Tag", () => ({ __esModule: true, default: {} }));
jest.mock("../../../models/TicketTag", () => ({ __esModule: true, default: {} }));

import {
  extractBaileysCtwa,
  buildConversionEvent
} from "../CtwaAttributionService";

describe("extractBaileysCtwa", () => {
  it("extrai anúncio de qualquer tipo de mensagem", () => {
    const content = {
      imageMessage: {
        contextInfo: {
          externalAdReply: {
            sourceType: "ad",
            sourceId: "120210000000",
            ctwaClid: "clid-1",
            title: "Teste Regional"
          }
        }
      }
    };
    expect(extractBaileysCtwa(content)).toEqual({
      ctwaClid: "clid-1",
      adId: "120210000000",
      adHeadline: "Teste Regional"
    });
  });

  it("ignora link preview comum (externalAdReply sem anúncio)", () => {
    const content = {
      extendedTextMessage: {
        contextInfo: { externalAdReply: { sourceUrl: "https://x.com", title: "X" } }
      }
    };
    expect(extractBaileysCtwa(content)).toBeNull();
    expect(extractBaileysCtwa(undefined)).toBeNull();
  });

  it("descarta sourceId forjado (não numérico) — vira path na Graph", () => {
    const content = {
      extendedTextMessage: {
        contextInfo: {
          externalAdReply: { sourceType: "ad", sourceId: "../me/accounts", ctwaClid: "c" }
        }
      }
    };
    expect(extractBaileysCtwa(content)).toMatchObject({ adId: null, ctwaClid: "c" });
  });
});

describe("buildConversionEvent", () => {
  const base = { ctwaClid: "clid-1", updatedAt: new Date("2026-12-01T12:00:00Z") };

  it("Purchase com valor quando o ticket tem valor de negócio", () => {
    const event = buildConversionEvent({ ...base, value: 150 } as any, "waba-1");
    expect(event).toMatchObject({
      event_name: "Purchase",
      event_time: 1796126400,
      action_source: "business_messaging",
      messaging_channel: "whatsapp",
      user_data: { whatsapp_business_account_id: "waba-1", ctwa_clid: "clid-1" },
      custom_data: { currency: "BRL", value: 150 }
    });
  });

  it("LeadSubmitted sem custom_data quando não há valor", () => {
    const event = buildConversionEvent({ ...base, value: null } as any, "waba-1");
    expect(event.event_name).toBe("LeadSubmitted");
    expect(event).not.toHaveProperty("custom_data");
  });
});
