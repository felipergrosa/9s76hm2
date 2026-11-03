import express from "express";

import * as MessageController from "../../controllers/api/MessageController";
import isAuth from "../../middleware/isAuth";
import checkPermission from "../../middleware/checkPermission";

const apiMessageRoutes = express.Router();

// Endpoint de dump em massa de mensagens (PII): exige a mesma permissão
// de exportação em massa do relatório de contatos — "tickets.view" deixava
// qualquer atendente baixar todas as mensagens da empresa.
apiMessageRoutes.get("/messagesRange", isAuth, checkPermission("contacts.export"), MessageController.show);

export default apiMessageRoutes;
