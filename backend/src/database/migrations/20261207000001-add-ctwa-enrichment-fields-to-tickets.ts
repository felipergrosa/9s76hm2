import { QueryInterface, DataTypes } from "sequelize";

// Enriquecimento da atribuição Click-to-WhatsApp (CTWA):
// - campaignName/adsetName/adName/adAccountId: resolvidos via Marketing API
//   (GET /{ad_id}) a partir do adId gravado no primeiro contato.
// - ctwaConversionSentAt: marca o envio do evento para a Conversions API
//   (Meta não deduplica eventos de Business Messaging — dedupe é nosso).
//
// Idempotente: checa cada coluna antes de criar.
const COLUMNS = [
  "campaignName",
  "adsetName",
  "adName",
  "adAccountId"
];

module.exports = {
  up: async (queryInterface: QueryInterface) => {
    const table = "Tickets";
    const tableInfo = (await queryInterface.describeTable(table)) as Record<
      string,
      any
    >;

    for (const column of COLUMNS) {
      if (!tableInfo[column]) {
        await queryInterface.addColumn(table, column, {
          type: DataTypes.STRING,
          allowNull: true
        });
      }
    }

    if (!tableInfo.ctwaConversionSentAt) {
      await queryInterface.addColumn(table, "ctwaConversionSentAt", {
        type: DataTypes.DATE,
        allowNull: true
      });
    }
  },

  down: async (queryInterface: QueryInterface) => {
    const table = "Tickets";
    const tableInfo = (await queryInterface.describeTable(table)) as Record<
      string,
      any
    >;

    for (const column of [...COLUMNS, "ctwaConversionSentAt"]) {
      if (tableInfo[column]) {
        await queryInterface.removeColumn(table, column);
      }
    }
  }
};
