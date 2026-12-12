import React, { useEffect, useState } from "react";
import {
  Box,
  FormControl,
  InputLabel,
  MenuItem,
  Select,
  Typography,
} from "@material-ui/core";
import { Alert } from "@material-ui/lab";

import api from "../../services/api";
import TemplateVariableMapper from "../TemplateVariableMapper";

// Template aprovado para os tickets de UMA conexão oficial que estão fora da
// janela de 24h. value: { templateName, languageCode, variablesConfig } | undefined
const WindowTemplateSelect = ({ whatsappId, connectionName, count, value, onChange }) => {
  const [templates, setTemplates] = useState([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setFailed(false);

    Promise.all([
      api.get(`/whatsapp/${whatsappId}/templates`),
      api.get(`/whatsapp/${whatsappId}`),
    ])
      .then(([templatesRes, whatsappRes]) => {
        if (!active) return;
        const all = templatesRes.data.templates || [];
        const allowed = whatsappRes.data.allowedTemplates;
        setTemplates(
          Array.isArray(allowed) && allowed.length > 0
            ? all.filter((t) => allowed.includes(t.id))
            : all
        );
      })
      .catch(() => active && setFailed(true))
      .finally(() => active && setLoading(false));

    return () => {
      active = false;
    };
  }, [whatsappId]);

  const selected = templates.find(
    (t) => t.name === value?.templateName && t.language === value?.languageCode
  );

  const handleSelect = (event) => {
    const template = templates.find((t) => t.id === event.target.value);
    onChange(
      template
        ? { templateName: template.name, languageCode: template.language || "pt_BR" }
        : undefined
    );
  };

  return (
    <Box mt={2}>
      <Alert severity="warning">
        <Typography variant="body2">
          {count} ticket(s) da conexão <strong>{connectionName}</strong> estão fora da
          janela de 24h e não podem receber a mensagem livre. Escolha um template para
          eles ou deixe sem template: eles aparecerão como erro no resultado.
        </Typography>
      </Alert>

      <FormControl variant="outlined" fullWidth margin="dense" disabled={loading || failed}>
        <InputLabel>Template para fora da janela</InputLabel>
        <Select
          value={selected?.id || ""}
          onChange={handleSelect}
          label="Template para fora da janela"
        >
          <MenuItem value="">
            <em>Não enviar a estes tickets</em>
          </MenuItem>
          {templates.map((t) => (
            <MenuItem key={t.id} value={t.id}>
              {t.name} ({t.language}) • {t.category}
            </MenuItem>
          ))}
        </Select>
      </FormControl>

      {failed && (
        <Typography variant="caption" color="error">
          Não foi possível carregar os templates desta conexão.
        </Typography>
      )}

      {selected && (
        <Box mt={1}>
          <Typography variant="caption" color="textSecondary">
            A Meta cobra por template enviado.
          </Typography>
          <TemplateVariableMapper
            key={selected.id}
            whatsappId={whatsappId}
            templateName={selected.name}
            languageCode={selected.language || "pt_BR"}
            value={value.variablesConfig}
            onChange={(variablesConfig) => onChange({ ...value, variablesConfig })}
          />
        </Box>
      )}
    </Box>
  );
};

export default WindowTemplateSelect;
