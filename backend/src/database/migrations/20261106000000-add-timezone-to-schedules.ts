import { QueryInterface, DataTypes } from "sequelize";

module.exports = {
  up: (queryInterface: QueryInterface) => {
    return Promise.all([
      queryInterface.addColumn("Schedules", "timezone", {
        type: DataTypes.STRING,
        allowNull: true,
        defaultValue: "America/Sao_Paulo"
      }),
      queryInterface.addColumn("Schedules", "recurrenceRule", {
        type: DataTypes.STRING,
        allowNull: true
      })
    ]);
  },

  down: (queryInterface: QueryInterface) => {
    return Promise.all([
      queryInterface.removeColumn("Schedules", "timezone"),
      queryInterface.removeColumn("Schedules", "recurrenceRule")
    ]);
  }
};
