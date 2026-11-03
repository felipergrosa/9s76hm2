import { QueryInterface, DataTypes } from "sequelize";

module.exports = {
  up: (queryInterface: QueryInterface) => {
    return Promise.all([
      queryInterface.addColumn("Schedules", "templateName", {
        type: DataTypes.STRING,
        allowNull: true
      }),
      queryInterface.addColumn("Schedules", "languageCode", {
        type: DataTypes.STRING,
        allowNull: true
      })
    ]);
  },

  down: (queryInterface: QueryInterface) => {
    return Promise.all([
      queryInterface.removeColumn("Schedules", "templateName"),
      queryInterface.removeColumn("Schedules", "languageCode")
    ]);
  }
};
