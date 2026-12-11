import React, { useContext, useState, useEffect, useReducer, useRef, useCallback, useMemo } from "react";
import { isSameDay, parseISO, format } from "date-fns";
import clsx from "clsx";
import { isNil } from "lodash";
import { blue, green } from "@material-ui/core/colors";
import {
  Button,
  CircularProgress,
  Divider,
  IconButton,
  makeStyles,
  Dialog,
  DialogContent,
  Avatar,
} from "@material-ui/core";

import {
  AccessTime,
  Done,
  DoneAll,
  ExpandMore,
  GetApp,
  Facebook,
  Instagram,
  Reply,
  RecordVoiceOver,
} from "@material-ui/icons";

import MarkdownWrapper from "../MarkdownWrapper";
import VcardPreview from "../VcardPreview";
import LazyContactAvatar from "../LazyContactAvatar";
import LocationPreview from "../LocationPreview";
import ModalImageCors from "../ModalImageCors";
import MediaModal from "../MediaModal";
import LazyMedia from "../LazyMedia";
import MessageOptionsMenu from "../MessageOptionsMenu";
import whatsBackground from "../../assets/wa-background.png";
import whatsBackgroundDark from "../../assets/wa-background-dark.png";
import YouTubePreview from "../ModalYoutubeCors";

import { ReplyMessageContext } from "../../context/ReplyingMessage/ReplyingMessageContext";
import { ForwardMessageContext } from "../../context/ForwarMessage/ForwardMessageContext";
import { OptimisticMessageContext } from "../../context/OptimisticMessage/OptimisticMessageContext";

import api from "../../services/api";
import toastError from "../../errors/toastError";
import { i18n } from "../../translate/i18n";
import SelectMessageCheckbox from "./SelectMessageCheckbox";
import useCompanySettings from "../../hooks/useSettings/companySettings";
import { AuthContext } from "../../context/Auth/AuthContext";
import { QueueSelectedContext } from "../../context/QueuesSelected/QueuesSelectedContext";
import AudioModal from "../AudioModal";
import SafeMediaPreview from "../SafeMediaPreview";
import AdMetaPreview from "../AdMetaPreview";
import ButtonsPreview from "../ButtonsPreview";
// import PdfModal from "../PdfModal";
// import LinkPreview from "../LinkPreview";

import { useParams, useHistory } from 'react-router-dom';
import { getBackendUrl } from "../../config";
import logger from "../../utils/logger";

// Helper seguro para trim de strings - evita erros quando valor não é string
const safeTrim = (value) => {
  if (typeof value === 'string') return value.trim();
  if (value == null) return '';
  return String(value).trim();
};

const safeJsonParse = (value) => {
  if (!value) return null;
  if (typeof value === "object") return value;

  try {
    return JSON.parse(value);
  } catch (error) {
    return null;
  }
};

const bytesToBase64 = (value) => {
  if (!value) return "";

  if (typeof value === "string") {
    return value.trim();
  }

  let bytes = null;

  if (Array.isArray(value)) {
    bytes = value;
  } else if (Array.isArray(value?.data)) {
    bytes = value.data;
  } else if (typeof value === "object") {
    const numericKeys = Object.keys(value)
      .filter((key) => /^\d+$/.test(key))
      .sort((a, b) => Number(a) - Number(b));

    if (numericKeys.length > 0) {
      bytes = numericKeys.map((key) => value[key]);
    }
  }

  if (!bytes || bytes.length === 0) {
    return "";
  }

  let binary = "";
  const chunkSize = 0x8000;

  for (let index = 0; index < bytes.length; index += chunkSize) {
    const chunk = bytes.slice(index, index + chunkSize);
    binary += String.fromCharCode(...chunk);
  }

  return btoa(binary);
};

const normalizePreviewImage = (value, mimeType = "image/jpeg") => {
  const normalized = bytesToBase64(value);

  if (!normalized) return "";

  if (normalized.startsWith("http") || normalized.startsWith("data:")) {
    return normalized;
  }

  if (normalized === "no-image") {
    return "";
  }

  return `data:${mimeType};base64,${normalized}`;
};

const extractExtendedTextMessage = (payload) => {
  const message = payload?.message;

  return (
    message?.extendedTextMessage ||
    message?.ephemeralMessage?.message?.extendedTextMessage ||
    message?.viewOnceMessage?.message?.extendedTextMessage ||
    message?.viewOnceMessageV2?.message?.extendedTextMessage ||
    message?.viewOnceMessageV2Extension?.message?.extendedTextMessage ||
    null
  );
};

const parseLegacyLinkPreviewBody = (body) => {
  if (typeof body !== "string" || !body.includes(" | ")) {
    return null;
  }

  const parts = body.split(" | ");
  if (parts.length < 4) {
    return null;
  }

  const [rawImage, rawSourceUrl, rawTitle, rawDescription, ...rawMessageParts] = parts;
  const image = safeTrim(rawImage);
  const sourceUrl = safeTrim(rawSourceUrl);
  const title = safeTrim(rawTitle);
  const description = safeTrim(rawDescription);
  const messageText = safeTrim(rawMessageParts.join(" | "));

  const looksLikePreview =
    image === "no-image" ||
    image.startsWith("http") ||
    image.startsWith("data:") ||
    sourceUrl.startsWith("http");

  if (!looksLikePreview) {
    return null;
  }

  return {
    image,
    sourceUrl,
    title,
    description,
    messageText,
    isLegacyEncoded: true,
  };
};

// Baileys: anúncio (externalAdReply) pode vir em qualquer tipo de conteúdo
// (texto, imagem, vídeo), inclusive embrulhado em ephemeral/viewOnce
const findExternalAdReply = (content, depth = 0) => {
  if (!content || typeof content !== "object" || depth > 3) return null;
  for (const value of Object.values(content)) {
    if (!value || typeof value !== "object") continue;
    if (value.contextInfo?.externalAdReply) return value.contextInfo.externalAdReply;
    if (value.message) {
      const nested = findExternalAdReply(value.message, depth + 1);
      if (nested) return nested;
    }
  }
  return null;
};

// API oficial: anúncio Click-to-WhatsApp chega em message.referral
// (headline/body/thumbnail_url/image_url/source_url) — mapeado para o
// mesmo formato do externalAdReply do Baileys
// ponytail: thumbnail_url/image_url são URLs assinadas da CDN da Meta e
// expiram; se precisar de preview permanente, baixar a mídia no webhook.
const referralToAdReply = (referral) =>
  referral
    ? {
        sourceUrl: referral.source_url,
        title: referral.headline,
        body: referral.body,
        thumbnailUrl: referral.thumbnail_url || referral.image_url,
      }
    : null;

const extractLinkPreviewData = (message) => {
  const payload = safeJsonParse(message?.dataJson);
  const customPreview = payload?.__linkPreview;
  const extendedTextMessage = extractExtendedTextMessage(payload);
  const externalAdReply =
    extendedTextMessage?.contextInfo?.externalAdReply ||
    payload?.message?.listResponseMessage?.contextInfo?.externalAdReply ||
    findExternalAdReply(payload?.message) ||
    referralToAdReply(payload?.message?.referral) ||
    null;
  const legacyPreview = parseLegacyLinkPreviewBody(message?.body);

  const sourceUrl = safeTrim(
    customPreview?.sourceUrl ||
    customPreview?.url ||
    externalAdReply?.sourceUrl ||
    extendedTextMessage?.matchedText ||
    legacyPreview?.sourceUrl
  );

  const title = safeTrim(
    customPreview?.title ||
    externalAdReply?.title ||
    extendedTextMessage?.title ||
    legacyPreview?.title
  );

  const description = safeTrim(
    customPreview?.description ||
    externalAdReply?.body ||
    extendedTextMessage?.description ||
    legacyPreview?.description
  );

  const image = normalizePreviewImage(
    customPreview?.image ||
    externalAdReply?.jpegThumbnail ||
    externalAdReply?.thumbnail ||
    externalAdReply?.thumbnailUrl ||
    extendedTextMessage?.jpegThumbnail ||
    legacyPreview?.image
  );

  const messageText = safeTrim(
    customPreview?.messageText ||
    extendedTextMessage?.text ||
    legacyPreview?.messageText
  );

  if (!sourceUrl && !title && !description && !image) {
    return null;
  }

  return {
    image,
    sourceUrl,
    title,
    body: description,
    messageText,
    isLegacyEncoded: !!legacyPreview?.isLegacyEncoded,
  };
};

const getRenderableMessageBody = (message, linkPreviewData) => {
  if (!linkPreviewData) {
    return message?.body || "";
  }

  if (linkPreviewData.isLegacyEncoded) {
    return linkPreviewData.messageText || linkPreviewData.sourceUrl || "";
  }

  if (message?.mediaType === "adMetaPreview") {
    return linkPreviewData.messageText || message?.body || linkPreviewData.sourceUrl || "";
  }

  return message?.body || linkPreviewData.messageText || "";
};

const useStyles = makeStyles((theme) => ({
  messagesListWrapper: {
    overflow: "hidden",
    position: "relative",
    display: "flex",
    flexDirection: "column",
    flexGrow: 1,
    width: "100%",
    // Evita overflow horizontal no mobile
    overflowX: 'hidden',
    // Remover restrição que causava barra horizontal
    // minWidth: 300,
    minHeight: 200,
    [theme.breakpoints.down('sm')]: {
      minHeight: 150,
    }
  },
  loadingCenter: {
    position: 'absolute',
    left: '50%',
    top: '50%',
    transform: 'translate(-50%, -50%)',
    zIndex: 2,
  },
  fadeHidden: {
    opacity: 0,
    transition: 'opacity 180ms ease',
    pointerEvents: 'none',
  },
  fadeShown: {
    opacity: 1,
    transition: 'opacity 180ms ease',
  },

  currentTick: {
    alignItems: "center",
    textAlign: "center",
    alignSelf: "center",
    width: "95%",
    backgroundColor: "transparent",
    margin: "10px",
    borderRadius: "10px",
    display: "flex",
    justifyContent: "center",
    alignItems: "center",
    '&:before': {
      content: '""',
      flex: 1,
      display: 'block',
      height: 'calc(var(--b) + var(--s)/(2*tan(var(--a)/2)))',
      margin: '0 10px',
      background: theme.mode === 'light' ? '#A9A9A9' : '#444',
      '--a': '90deg',
      '--s': '10px',
      '--b': '3px',
      '--_g': 'var(--s) repeat-x conic-gradient(from calc(var(--a)/-2) at bottom, #0000, #000 1deg calc(var(--a) - 1deg), #0000 var(--a))',
      mask: '50% calc(-1*var(--b))/var(--_g) exclude, 50%/var(--_g)',
      WebkitMask: '50% calc(-1*var(--b))/var(--_g) exclude, 50%/var(--_g)',
    },
    '&:after': {
      content: '""',
      flex: 1,
      display: 'block',
      height: 'calc(var(--b) + var(--s)/(2*tan(var(--a)/2)))',
      margin: '0 10px',
      background: theme.mode === 'light' ? '#A9A9A9' : '#444',
      '--a': '90deg',
      '--s': '10px',
      '--b': '3px',
      '--_g': 'var(--s) repeat-x conic-gradient(from calc(var(--a)/-2) at bottom, #0000, #000 1deg calc(var(--a) - 1deg), #0000 var(--a))',
      mask: '50% calc(-1*var(--b))/var(--_g) exclude, 50%/var(--_g)',
      WebkitMask: '50% calc(-1*var(--b))/var(--_g) exclude, 50%/var(--_g)',
    },
  },
  messageAvatar: {
    width: 30,
    height: 30,
    marginRight: 8,
    // alignSelf: "flex-end", // Removido para alinhar ao topo (ao lado do nome)
    // marginBottom: 5,
    marginTop: 2, // Ajuste fino para alinhar com o topo do balão
    fontSize: 14,
    fontWeight: "bold",
  },

  currentTicktText: {
    display: "inline-block",
    fontWeight: 'bold',
    padding: "0 8px",
    alignSelf: "center",
    marginLeft: "0px",
    backgroundColor: "transparent",
  },

  currentTickContent: {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    lineHeight: 1.1,
  },

  currentTickSubText: {
    fontSize: 11,
    color: "#000",
    marginTop: 2,
  },

  // Wrapper para linha de mensagem com checkbox de seleção
  messageRowWrapper: {
    display: "flex",
    alignItems: "flex-start",
    width: "100%",
    padding: "0 8px",
    transition: "background-color 0.15s ease",
  },
  messageRowWrapperSelected: {
    backgroundColor: "rgba(0, 168, 132, 0.12)",
  },
  messageRowCheckbox: {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    minWidth: 40,
    paddingTop: 8,
  },
  messageRowContent: {
    flex: 1,
    display: "flex",
    flexDirection: "column",
    minWidth: 0,
  },
  messagesList: {
    backgroundImage: theme.mode === 'light' ? `url(${whatsBackground})` : `url(${whatsBackgroundDark})`,
    backgroundColor: theme.mode === 'light' ? "transparent" : "#0b0b0d",
    display: "flex",
    flexDirection: "column",
    flexGrow: 1,
    padding: "20px 20px 20px 20px",
    overflowY: "auto",
    overflowX: "hidden", // CRÍTICO: Evita overflow horizontal
    overscrollBehavior: 'contain',
    WebkitOverflowScrolling: 'touch',
    ...theme.scrollbarStyles,
    // Força contenção dentro do viewport
    maxWidth: "100%",
    boxSizing: "border-box",
    [theme.breakpoints.down('sm')]: {
      // Mais espaço inferior para não ficar encoberto pelo composer
      padding: '8px 12px 20px 12px',
      overflowX: 'hidden',
      overscrollBehavior: 'contain',
    }
  },
  dragElement: {
    background: 'rgba(255, 255, 255, 0.8)',
    position: "absolute",
    width: "100%",
    height: "100%",
    zIndex: 999999,
    textAlign: "center",
    fontSize: "3em",
    border: "5px dashed #333",
    color: '#333',
    display: "flex",
    justifyContent: "center",
    alignItems: "center"
  },
  circleLoading: {
    color: blue[500],
    position: "absolute",
    opacity: "70%",
    top: 0,
    left: "50%",
    marginTop: 12,
  },

  messageLeft: {
    marginRight: 20,
    marginTop: 2,
    minWidth: 150,
    maxWidth: 350, // Mesmo tamanho que messageRight
    height: "auto",
    display: "block",
    position: "relative",
    wordWrap: "break-word",
    "&:hover #messageActionsButton": {
      display: "flex",
      position: "absolute",
      top: 0,
      right: 0,
    },

    whiteSpace: "pre-wrap",
    backgroundColor: theme.mode === 'light' ? "#ffffff" : "#202c33",
    color: theme.mode === 'light' ? "#303030" : "#ffffff",
    alignSelf: "flex-start",
    borderTopLeftRadius: 0,
    borderTopRightRadius: 8,
    borderBottomLeftRadius: 8,
    borderBottomRightRadius: 8,
    paddingLeft: 5,
    paddingRight: 5,
    paddingTop: 5,
    paddingBottom: 0,
    boxShadow: theme.mode === 'light' ? "0 1px 1px #b3b3b3" : "0 1px 1px #000000",
    [theme.breakpoints.down('sm')]: {
      marginRight: 10,
      maxWidth: 280,
    },
  },

  // Balão maior apenas para áudios recebidos
  messageLeftAudio: {
    // largura responsiva: cresce até ~760px, respeitando viewport e sidebars
    width: "min(760px, calc(100vw - 220px))",
    maxWidth: 400,
    minWidth: 120,
  },

  // Balão maior para áudios enviados
  messageRightAudio: {
    // espelha o comportamento do lado esquerdo
    width: "min(760px, calc(100vw - 220px)) !important",
    maxWidth: "400px !important",
    minWidth: "120px !important",
  },

  quotedContainerLeft: {
    margin: "-3px -80px 6px -6px",
    overflow: "hidden",
    backgroundColor: theme.mode === 'light' ? "rgba(0, 0, 0, 0.05)" : "rgba(255, 255, 255, 0.05)",
    borderRadius: "7.5px",
    display: "flex",
    position: "relative",
    cursor: "pointer",
    transition: "background-color 0.2s",
    "&:hover": {
      backgroundColor: theme.mode === 'light' ? "rgba(0, 0, 0, 0.08)" : "rgba(255, 255, 255, 0.08)",
    }
  },

  quotedMsg: {
    padding: "6px 8px",
    maxWidth: 300,
    height: "auto",
    display: "block",
    whiteSpace: "pre-wrap",
    overflow: "hidden",
    fontSize: "13px",
    lineHeight: "1.4",
  },

  quotedSideColorLeft: {
    flex: "none",
    width: "4px",
    backgroundColor: "#06cf9c",
    borderTopLeftRadius: "7.5px",
    borderBottomLeftRadius: "7.5px",
  },

  messageRight: {
    marginLeft: 20,
    marginTop: 2,
    minWidth: 100,
    maxWidth: 350, // Mesmo tamanho que messageLeft
    height: "auto",
    display: "block",
    position: "relative",
    "&:hover #messageActionsButton": {
      display: "flex",
      position: "absolute",
      top: 0,
      right: 0,
    },
    whiteSpace: "pre-wrap",
    backgroundColor: theme.mode === 'light' ? "#dcf8c6" : "#005c4b",
    color: theme.mode === 'light' ? "#303030" : "#ffffff",
    alignSelf: "flex-end",
    borderTopLeftRadius: 8,
    borderTopRightRadius: 8,
    borderBottomLeftRadius: 8,
    borderBottomRightRadius: 0,
    paddingLeft: 5,
    paddingRight: 5,
    paddingTop: 5,
    paddingBottom: 0,
    boxShadow: theme.mode === 'light' ? "0 1px 1px #b3b3b3" : "0 1px 1px #000000",
    [theme.breakpoints.down('sm')]: {
      marginLeft: 10,
      maxWidth: 280,
    },
  },

  messageRightPrivate: {
    marginLeft: 20,
    marginTop: 2,
    minWidth: 100,
    maxWidth: 600,
    height: "auto",
    display: "block",
    position: "relative",
    "&:hover #messageActionsButton": {
      display: "flex",
      position: "absolute",
      top: 0,
      right: 0,
    },
    whiteSpace: "pre-wrap",
    backgroundColor: "#F0E68C",
    color: "#303030",
    alignSelf: "flex-end",
    borderTopLeftRadius: 8,
    borderTopRightRadius: 8,
    borderBottomLeftRadius: 8,
    borderBottomRightRadius: 0,
    paddingLeft: 5,
    paddingRight: 5,
    paddingTop: 5,
    paddingBottom: 0,
    boxShadow: theme.mode === 'light' ? "0 1px 1px #b3b3b3" : "0 1px 1px #000000"
  },

  // Estilo para mensagens de campanha (fundo laranja + indicador)
  messageCampaign: {
    marginLeft: 20,
    marginTop: 2,
    minWidth: 100,
    maxWidth: 350,
    height: "auto",
    display: "block",
    position: "relative",
    "&:hover #messageActionsButton": {
      display: "flex",
      position: "absolute",
      top: 0,
      right: 0,
    },
    whiteSpace: "pre-wrap",
    backgroundColor: "#FFE4B5", // Laranja claro
    color: "#303030",
    alignSelf: "flex-end",
    borderTopLeftRadius: 8,
    borderTopRightRadius: 8,
    borderBottomLeftRadius: 8,
    borderBottomRightRadius: 0,
    paddingLeft: 5,
    paddingRight: 5,
    paddingTop: 5,
    paddingBottom: 0,
    boxShadow: theme.mode === 'light' ? "0 1px 1px #b3b3b3" : "0 1px 1px #000000",
    [theme.breakpoints.down('sm')]: {
      marginLeft: 10,
      maxWidth: 280,
    },
  },

  // Badge de megafone para mensagens de campanha
  campaignBadge: {
    position: "absolute",
    top: -8,
    right: -8,
    backgroundColor: "#FF9800",
    borderRadius: "50%",
    width: 20,
    height: 20,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    fontSize: 12,
    zIndex: 5,
    boxShadow: "0 1px 3px rgba(0,0,0,0.3)",
  },

  // Estilo para mensagens de template (fundo azul claro + indicador)
  messageTemplate: {
    marginLeft: 20,
    marginTop: 2,
    minWidth: 100,
    maxWidth: 350,
    height: "auto",
    display: "block",
    position: "relative",
    "&:hover #messageActionsButton": {
      display: "flex",
      position: "absolute",
      top: 0,
      right: 0,
    },
    whiteSpace: "pre-wrap",
    backgroundColor: "#E3F2FD", // Azul claro
    color: "#303030",
    alignSelf: "flex-end",
    borderTopLeftRadius: 8,
    borderTopRightRadius: 8,
    borderBottomLeftRadius: 8,
    borderBottomRightRadius: 0,
    paddingLeft: 5,
    paddingRight: 5,
    paddingTop: 5,
    paddingBottom: 0,
    boxShadow: theme.mode === 'light' ? "0 1px 1px #b3b3b3" : "0 1px 1px #000000",
    [theme.breakpoints.down('sm')]: {
      marginLeft: 10,
      maxWidth: 280,
    },
  },

  // Badge de template para mensagens de template
  templateBadge: {
    position: "absolute",
    top: -8,
    right: -8,
    backgroundColor: "#2196F3",
    borderRadius: "50%",
    width: 20,
    height: 20,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    fontSize: 12,
    zIndex: 5,
    boxShadow: "0 1px 3px rgba(0,0,0,0.3)",
  },

  quotedContainerRight: {
    margin: "-3px -80px 6px -6px",
    overflowY: "hidden",
    backgroundColor: theme.mode === 'light' ? "rgba(0, 0, 0, 0.08)" : "rgba(0, 0, 0, 0.2)",
    borderRadius: "7.5px",
    display: "flex",
    position: "relative",
    cursor: "pointer",
    transition: "background-color 0.2s",
    "&:hover": {
      backgroundColor: theme.mode === 'light' ? "rgba(0, 0, 0, 0.12)" : "rgba(0, 0, 0, 0.3)",
    }
  },

  quotedMsgRight: {
    padding: "6px 8px",
    maxWidth: 300,
    height: "auto",
    whiteSpace: "pre-wrap",
    fontSize: "13px",
    lineHeight: "1.4",
  },

  quotedSideColorRight: {
    flex: "none",
    width: "4px",
    backgroundColor: "#06cf9c",
    borderTopLeftRadius: "7.5px",
    borderBottomLeftRadius: "7.5px",
  },

  messageActionsButton: {
    display: "none",
    position: "relative",
    color: "#999",
    zIndex: 1,
    backgroundColor: "inherit",
    opacity: "90%",
    "&:hover, &.Mui-focusVisible": { backgroundColor: "inherit" },
  },

  messageContactName: {
    display: "flex",
    fontWeight: 500,
    fontSize: 13,
    marginBottom: 2,
    // Cor padrão; será sobrescrita inline por participante
    color: "#6bcbef",
  },

  quotedContactName: {
    display: "block",
    fontWeight: 600,
    fontSize: "13px",
    marginBottom: "4px",
    color: "#06cf9c",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },

  textContentItem: {
    overflowWrap: "break-word",
    wordWrap: "break-word",
    wordBreak: "break-word",
    padding: "3px 80px 6px 6px",
    maxWidth: "100%",
    boxSizing: "border-box",
  },

  // Versão compacta do balão quando não há texto exibido (ex.: PDF sem legenda)
  textContentItemCompact: {
    padding: "3px 10px 6px 6px",
  },

  textContentItemDeleted: {
    fontStyle: "italic",
    color: "rgba(0, 0, 0, 0.36)",
    overflowWrap: "break-word",
    padding: "3px 80px 6px 6px",
  },

  messageMedia: {
    objectFit: "cover",
    width: "256px !important",
    height: "256px !important",
    marginBottom: 12,
    borderTopLeftRadius: 8,
    borderTopRightRadius: 8,
    borderBottomLeftRadius: 8,
    borderBottomRightRadius: 8,
    display: "block",
    [theme.breakpoints.down('sm')]: {
      width: "220px !important",
      height: "220px !important",
    },
  },

  fileFrame: {
    width: 256,
    height: 256,
    maxWidth: '100%',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 12,
    borderRadius: 8,
    backgroundColor: theme.mode === 'light' ? '#f0f0f0' : '#2a2f32',
    overflow: 'hidden',
    textAlign: 'center',
    padding: 12,
  },
  fileName: {
    fontSize: 13,
    fontWeight: 500,
    maxWidth: '100%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    marginTop: 6,
    marginBottom: 8,
  },

  // Classe específica para stickers/GIFs - tamanho pequeno fixo
  stickerMedia: {
    objectFit: "contain",
    maxWidth: "150px !important",
    maxHeight: "150px !important",
    backgroundColor: "transparent",
  },
  // Balão transparente para stickers (sem fundo)
  messageStickerLeft: {
    marginRight: 20,
    marginTop: 2,
    display: "block",
    position: "relative",
    alignSelf: "flex-start",
    backgroundColor: "transparent !important",
    boxShadow: "none !important",
    padding: 0,
    "&:hover #messageActionsButton": {
      display: "flex",
      position: "absolute",
      top: 0,
      right: 0,
    },
  },
  messageStickerRight: {
    marginLeft: 20,
    marginTop: 2,
    display: "block",
    position: "relative",
    alignSelf: "flex-end",
    backgroundColor: "transparent !important",
    boxShadow: "none !important",
    padding: 0,
    "&:hover #messageActionsButton": {
      display: "flex",
      position: "absolute",
      top: 0,
      right: 0,
    },
  },
  stickerTimestamp: {
    display: "block",
    textAlign: "right",
    fontSize: 11,
    color: theme.mode === 'light' ? "#667781" : "#8696a0",
    marginTop: 2,
    width: "auto !important",
    height: "auto !important",
    marginBottom: 12,
    borderTopLeftRadius: 8,
    borderTopRightRadius: 8,
    borderBottomLeftRadius: 8,
    borderBottomRightRadius: 8,
    display: "block",
    [theme.breakpoints.down('sm')]: {
      maxWidth: "100px !important",
      maxHeight: "100px !important",
    },
  },

  mediaWrapper: {
    position: "relative",
    display: "inline-block",
    maxWidth: "100%",
    overflow: "hidden",
  },

  // Overlay de loading para mensagens de mídia pendentes (upload em andamento)
  mediaLoadingOverlay: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: "rgba(0, 0, 0, 0.5)",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    zIndex: 10,
    borderRadius: 8,
  },

  hdBadge: {
    position: "absolute",
    top: 6,
    left: 6,
    backgroundColor: "rgba(0,0,0,0.6)",
    color: "#fff",
    fontWeight: 700,
    fontSize: 10,
    padding: "2px 4px",
    borderRadius: 3,
    lineHeight: 1,
    zIndex: 2,
    border: theme.mode === 'light' ? "1px solid rgba(255,255,255,0.8)" : "1px solid rgba(255,255,255,0.5)",
    letterSpacing: 0.5,
    userSelect: "none",
    pointerEvents: "none",
  },

  timestamp: {
    fontSize: 11,
    position: "absolute",
    bottom: 0,
    right: 8,
    color: "#999",
  },

  audioDuration: {
    fontSize: 11,
    position: "absolute",
    bottom: 0,
    left: 80,
    color: "#999",
  },

  forwardMessage: {
    fontSize: 12,
    fontStyle: "italic",
    position: "absolute",
    top: 0,
    left: 5,
    color: "#999",
    display: "flex",
    alignItems: "center"
  },

  dailyTimestamp: {
    alignItems: "center",
    textAlign: "center",
    alignSelf: "center",
    width: "110px",
    backgroundColor: "#e1f3fb",
    margin: "10px",
    borderRadius: "10px",
    boxShadow: "0 1px 1px #b3b3b3",
  },

  dailyTimestampText: {
    color: "#808888",
    padding: 8,
    alignSelf: "center",
    marginLeft: "0px",
  },

  ackIcons: {
    fontSize: 18,
    verticalAlign: "middle",
    marginLeft: 4,
  },

  deletedIcon: {
    fontSize: 18,
    verticalAlign: "middle",
    marginRight: 4,
  },

  ackDoneAllIcon: {
    color: blue[500],
    fontSize: 18,
    verticalAlign: "middle",
    marginLeft: 4,
  },

  ackPlayedIcon: {
    color: green[500],
    fontSize: 18,
    verticalAlign: "middle",
    marginLeft: 4,
  },
  downloadMedia: {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "inherit",
    padding: 10,
    color: theme.mode === "light" ? theme.palette.light : theme.palette.dark,
    width: "100%",
  },

  messageCenter: {
    marginTop: 5,
    alignItems: "center",
    verticalAlign: "center",
    alignContent: "center",
    backgroundColor: "#E1F5FEEB",
    fontSize: "12px",
    minWidth: 100,
    maxWidth: 270,
    color: "#272727",
    borderTopLeftRadius: 0,
    borderTopRightRadius: 8,
    borderBottomLeftRadius: 8,
    borderBottomRightRadius: 8,
    paddingLeft: 5,
    paddingRight: 5,
    paddingTop: 5,
    paddingBottom: 0,
    boxShadow: "0 1px 1px #b3b3b3",
  },

  deletedMessage: {
    color: '#f55d65'
  },

  messageReaction: {
    position: 'absolute',
    bottom: -10,
    right: 10,
    backgroundColor: theme.mode === 'light' ? '#fff' : '#202c33',
    borderRadius: '16px',
    padding: '2px 6px 2px 6px',
    fontSize: '12px',
    boxShadow: '0 1px 2px rgba(0,0,0,0.3)',
    zIndex: 10,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: 26,
    height: 24,
    border: theme.mode === 'light' ? '1px solid #e1e1e1' : '1px solid #333',
    color: '#333',
    whiteSpace: 'nowrap'
  },
  messageReactionSpan: {
    margin: '0 1px',
    fontSize: '14px',
    lineHeight: '18px'
  }
}));

const getMessageIdentity = (message) => {
  if (!message) {
    return null;
  }

  if (message.wid) {
    return `wid:${message.wid}`;
  }

  if (message.id) {
    return `id:${message.id}`;
  }

  return null;
};

const upsertMessage = (state, incomingMessage) => {
  const incomingIdentity = getMessageIdentity(incomingMessage);

  if (!incomingIdentity) {
    return [...state, incomingMessage].sort((a, b) => (a.id || 0) - (b.id || 0));
  }

  const nextState = [...state];
  const messageIndex = nextState.findIndex((message) => {
    const currentIdentity = getMessageIdentity(message);
    return currentIdentity && currentIdentity === incomingIdentity;
  });

  if (messageIndex !== -1) {
    nextState[messageIndex] = {
      ...nextState[messageIndex],
      ...incomingMessage
    };
    return nextState; // Não precisa re-ordenar se apenas atualizou
  } else {
    nextState.push(incomingMessage);
    // Ordenação O(N) para uma lista já quase ordenada (inserção no fim)
    return nextState.sort((a, b) => (a.id || 0) - (b.id || 0));
  }
};

const reducer = (state, action) => {
  if (action.type === "LOAD_MESSAGES") {
    const messages = action.payload;
    const newMessages = [];
    const existingIdentities = new Set(state.map(message => getMessageIdentity(message)).filter(Boolean));

    messages.forEach((message) => {
      const identity = getMessageIdentity(message);
      if (!identity || !existingIdentities.has(identity)) {
        newMessages.push(message);
      }
    });

    const merged = [...newMessages, ...state];
    // Ordenar por timestamp/createdAt para manter ordem cronológica correta
    // Fallback para ID quando timestamps são iguais ou inválidos para garantir ordem determinística
    merged.sort((a, b) => {
      const timeA = a.timestamp || new Date(a.createdAt).getTime() || 0;
      const timeB = b.timestamp || new Date(b.createdAt).getTime() || 0;
      if (timeA !== timeB) return timeA - timeB;
      // Fallback para ID quando timestamps são iguais
      return (a.id || 0) - (b.id || 0);
    });
    return merged;
  }

  if (action.type === "ADD_MESSAGE") {
    const newMessage = action.payload;
    return upsertMessage(state, newMessage);
  }

  if (action.type === "UPDATE_MESSAGE") {
    const messageToUpdate = action.payload;
    return upsertMessage(state, messageToUpdate);
  }

  if (action.type === "ADD_MESSAGES") {
    const newMessages = action.payload;
    if (!Array.isArray(newMessages) || newMessages.length === 0) return state;

    let nextState = [...state];
    newMessages.forEach(msg => {
      const incomingIdentity = getMessageIdentity(msg);
      if (!incomingIdentity) {
        nextState.push(msg);
      } else {
        const index = nextState.findIndex(m => getMessageIdentity(m) === incomingIdentity);
        if (index !== -1) {
          nextState[index] = { ...nextState[index], ...msg };
        } else {
          nextState.push(msg);
        }
      }
    });

    // Ordenar por timestamp/createdAt para manter ordem cronológica correta
    // Fallback para ID quando timestamps são iguais ou inválidos para garantir ordem determinística
    return nextState.sort((a, b) => {
      const timeA = a.timestamp || new Date(a.createdAt).getTime() || 0;
      const timeB = b.timestamp || new Date(b.createdAt).getTime() || 0;
      if (timeA !== timeB) return timeA - timeB;
      // Fallback para ID quando timestamps são iguais
      return (a.id || 0) - (b.id || 0);
    });
  }

  if (action.type === "RESET") {
    return [];
  }

  if (action.type === "DELETE_MESSAGE") {
    const idToRemove = action.payload;
    const filtered = state.filter((m) => m.id !== idToRemove);
    return [...filtered];
  }

  // Marca todas mensagens como lidas (atualiza campo read e ack)
  if (action.type === "MARK_ALL_READ") {
    return state.map((msg) => ({
      ...msg,
      read: true,
      // Se não é fromMe, atualiza ack para indicar que foi lido
      ack: msg.fromMe ? msg.ack : Math.max(msg.ack || 0, 4)
    }));
  }
};

// Cores para nomes de participantes em grupos (paleta WhatsApp)
const GROUP_NAME_COLORS = [
  "#06cf9c", "#25d366", "#00a884", "#5b61b3",
  "#7c62a0", "#b660cd", "#e36f60", "#f0965b",
  "#f5a623", "#53bdeb", "#02a698", "#ea5455",
  "#667781", "#d4a373", "#8b5cf6", "#ec4899",
];

// Gera cor consistente baseada no contactId ou participant
const getParticipantColor = (message) => {
  const key = message.contactId || message.participant || message.contact?.id || 0;
  const numKey = typeof key === "number" ? key : String(key).split("").reduce((a, c) => a + c.charCodeAt(0), 0);
  return GROUP_NAME_COLORS[numKey % GROUP_NAME_COLORS.length];
};

const MessagesList = ({
  isGroup,
  onDrop,
  whatsappId,
  queueId,
  channel,
  ticketIdOverride,
  ticketDataOverride = null,
  readOnly = false,
  containerId = "messagesList",
}) => {
  const classes = useStyles();
  const [messagesList, dispatch] = useReducer(reducer, []);
  const [pageNumber, setPageNumber] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [refreshCounter, setRefreshCounter] = useState(0);
  const history = useHistory();
  const lastMessageRef = useRef();

  const [selectedMessage, setSelectedMessage] = useState({});
  const { setReplyingMessage } = useContext(ReplyMessageContext);
  const [anchorEl, setAnchorEl] = useState(null);
  const messageOptionsMenuOpen = Boolean(anchorEl);
  const { ticketId: routeTicketId } = useParams();
  const activeTicketId = ticketIdOverride || routeTicketId;

  const currentTicketId = useRef(activeTicketId);
  const currentTicketNumericId = useRef(null); // NOVO: Armazena o ID numérico real do ticket
  const { getAll } = useCompanySettings();
  const [dragActive, setDragActive] = useState(false);

  const [lgpdDeleteMessage, setLGPDDeleteMessage] = useState(false);
  const { selectedQueuesMessage } = useContext(QueueSelectedContext);

  const { user, socket } = useContext(AuthContext);
  const { getOptimisticMessages, removeOptimisticMessage } = useContext(OptimisticMessageContext);
  // Armazena a sala atual (idealmente ticket.uuid). Antes de sabermos o uuid, usa-se ticketId como fallback.
  const currentRoomIdRef = useRef(null);

  const { showSelectMessageCheckbox, selectedMessages } = useContext(ForwardMessageContext);

  const companyId = user.companyId;

  const [videoDialog, setVideoDialog] = useState({ open: false, url: null });
  const [pdfDialog, setPdfDialog] = useState({ open: false, url: null });

  // Estado para o modal de mídia (estilo WhatsApp)
  const [mediaModal, setMediaModal] = useState({
    open: false,
    mediaUrl: null,
    mediaType: "image",
    message: null
  });
  const messagesListRef = useRef(null);
  // Ref com a lista atual de mensagens para uso em efeitos/handlers estáveis
  // (evita recriar intervalos e listeners de socket a cada nova mensagem)
  const messagesListDataRef = useRef(messagesList);
  messagesListDataRef.current = messagesList;

  // Função para obter todas as mídias (imagens e vídeos) da conversa
  const getAllMediaFromConversation = useCallback(() => {
    return messagesList
      .filter(m => m.mediaType === "image" || m.mediaType === "video")
      .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  }, [messagesList]);

  // Função para abrir o modal de mídia
  const handleOpenMediaModal = useCallback((message) => {
    setMediaModal({
      open: true,
      mediaUrl: message.mediaUrl,
      mediaType: message.mediaType,
      message: message
    });
  }, []);

  // Função para fechar o modal de mídia
  const handleCloseMediaModal = useCallback(() => {
    setMediaModal({ open: false, mediaUrl: null, mediaType: "image", message: null });
  }, []);

  // Estado para transcrições de áudio
  const [transcriptions, setTranscriptions] = useState({}); // { messageId: { loading, text, error } }

  // Função para transcrever áudio
  const handleTranscribeAudio = async (message) => {
    if (!message?.mediaUrl) return;

    const messageId = message.id;

    // Se já está carregando ou já tem transcrição, não faz nada
    if (transcriptions[messageId]?.loading || transcriptions[messageId]?.text) return;

    // Extrair nome do arquivo da URL — remove query/hash (URLs assinadas
    // carregam ?mediaSignature=... que quebraria a busca do arquivo)
    const fileName = message.mediaUrl.split('/').pop()?.split('?')[0]?.split('#')[0];
    if (!fileName) return;

    setTranscriptions(prev => ({
      ...prev,
      [messageId]: { loading: true, text: null, error: null }
    }));

    try {
      const { data } = await api.get(`/messages/transcribeAudio/${encodeURIComponent(fileName)}`, {
        params: { ticketId: message.ticketId },
        // Whisper pode demorar mais que o timeout global (30s) em áudios longos
        timeout: 120000
      });

      setTranscriptions(prev => ({
        ...prev,
        [messageId]: {
          loading: false,
          text: data?.transcribedText?.transcribedText || data?.transcribedText || "",
          error: null
        }
      }));
    } catch (err) {
      console.error("Erro ao transcrever áudio:", err);
      const errorMessage = err?.response?.data?.error || err?.message || "Erro ao transcrever";
      setTranscriptions(prev => ({
        ...prev,
        [messageId]: {
          loading: false,
          text: null,
          error: errorMessage
        }
      }));
      toastError(errorMessage);
    }
  };

  // Helper para decidir qual contato exibir no avatar do áudio
  const backendUrl = getBackendUrl();
  // Helper para determinar qual contato usar para avatar
  const getAvatarContactForMessage = (msg, fallbackTicketContact = null) => {
    try {
      // Mensagens enviadas: usar avatar do usuário logado
      if (msg?.fromMe) {
        const currentUser = user || {};
        const imageName = currentUser?.profileImage;
        const url = imageName
          ? `${backendUrl}/public/company${companyId}/${imageName}`
          : null; // Retorna null para AvatarFallback mostrar iniciais
        return { name: currentUser?.name, urlPicture: url };
      }

      // Check both component prop and message/ticket data
      const messageIsGroup = isGroup || msg?.ticket?.isGroup || msg?.chat?.isGroup;

      // CORREÇÃO: Em grupos, buscar avatar do PARTICIPANTE individual, não do grupo
      if (messageIsGroup) {
        const c = msg?.contact;
        const participantNumber = msg?.participant?.replace(/@.*/, "")?.replace(/\D/g, "");
        const participantFallback =
          groupParticipantsMap[msg?.participant] ||
          groupParticipantsMap[`contact:${msg?.contact?.id}`] ||
          groupParticipantsMap[participantNumber];
        
        // Se o contact não é o grupo (isGroup=false), usar ele (é o participante individual)
        if (c && !c.isGroup) {
          return c;
        }

        if (participantFallback) {
          return participantFallback;
        }
        
        // Fallback: criar objeto com dados do participante para exibir iniciais
        // Usar senderName (pushName) como nome do participante
        return {
          name: msg.senderName || msg.participant?.replace(/@.*/, "") || "Participante",
          number: msg.participant,
          urlPicture: null, // Sem foto, vai usar iniciais coloridas
          profilePicUrl: null
        };
      }

      // Mensagens recebidas (não-grupo): preferir contact com imagem; caso não tenha, usar ticket.contact
      const c = msg?.contact;
      const hasPic = !!(c?.urlPicture || c?.profilePicUrl || c?.contact?.urlPicture || c?.contact?.profilePicUrl);
      if (hasPic) return c;

      // tenta pegar do próprio msg.ticket ou do fallback informado
      const ticketContact = msg?.ticket?.contact || fallbackTicketContact;
      if (ticketContact) return ticketContact;

      return c;
    } catch (e) {
      return msg?.contact || fallbackTicketContact || null;
    }
  };

  // Helper para extrair nome do arquivo no browser
  const getFileNameFromUrl = (url = "") => {
    try {
      const u = new URL(url, window.location.href);
      return u.pathname.split("/").pop() || "";
    } catch (e) {
      return (url || "").split("/").pop() || "";
    }
  };

  // Helper para formatar tamanho de arquivo
  const formatFileSize = (bytes) => {
    if (!bytes || bytes === 0) return "";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  // Helper para extrair nome limpo do arquivo (sem timestamp prefix)
  const getCleanFileName = (url = "", fallback = "") => {
    const raw = getFileNameFromUrl(url) || fallback;
    // Remove timestamp prefix: 1771880053372_nome.pdf → nome.pdf
    return raw.replace(/^\d{13}_/, "") || raw;
  };

  // Força download via fetch+blob para evitar abrir na mesma aba
  const handleDirectDownload = async (url) => {
    try {
      if (!url) return;
      const response = await fetch(url);
      if (!response.ok) return;
      const blob = await response.blob();
      const blobUrl = window.URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = blobUrl;
      a.download = getFileNameFromUrl(url) || "download";
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.URL.revokeObjectURL(blobUrl);
    } catch { }
  };

  // Exibe duração do áudio (mm:ss) usando apenas metadata do arquivo
  const AudioDurationTag = ({ src }) => {
    const spanRef = useRef(null);
    const audioRef = useRef(null);
    const [duration, setDuration] = useState(0);
    const [shouldLoad, setShouldLoad] = useState(false);

    useEffect(() => {
      const observer = new IntersectionObserver(([entry]) => {
        if (entry.isIntersecting) {
          setShouldLoad(true);
          observer.disconnect();
        }
      }, { rootMargin: '100px' });

      if (spanRef.current) observer.observe(spanRef.current);
      return () => observer.disconnect();
    }, []);

    useEffect(() => {
      if (!shouldLoad || !audioRef.current) return;
      const a = audioRef.current;
      const onLoaded = () => setDuration(a.duration || 0);
      const onDurationChange = () => setDuration(a.duration || 0);
      a.addEventListener("loadedmetadata", onLoaded);
      a.addEventListener("durationchange", onDurationChange);
      
      if (a.readyState >= 1) onLoaded();

      return () => {
        a.removeEventListener("loadedmetadata", onLoaded);
        a.removeEventListener("durationchange", onDurationChange);
      };
    }, [shouldLoad]);

    const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;
    const sourceUrl = isIOS ? (src || "").replace(".ogg", ".mp3") : src;

    const formatTime = (s) => {
      if (!isFinite(s) || s <= 0) return "";
      const m = Math.floor(s / 60);
      const sec = Math.floor(s % 60).toString().padStart(2, "0");
      return `${m}:${sec}`;
    };

    return (
      <span ref={spanRef} style={{ minWidth: "30px", display: "inline-block" }}>
        {formatTime(duration)}
        {shouldLoad && (
          <audio ref={audioRef} style={{ display: "none" }} preload="metadata">
            <source src={sourceUrl} type={isIOS ? "audio/mp3" : "audio/ogg"} />
          </audio>
        )}
      </span>
    );
  };

  // Componente de vídeo com selo HD
  const VideoWithHdBadge = ({ src, className, isGif }) => {
    const [isHd, setIsHd] = useState(false);
    const videoRef = useRef(null);

    const handleLoadedMetadata = useCallback(() => {
      const v = videoRef.current;
      if (!v) return;
      const w = v.videoWidth || 0;
      const h = v.videoHeight || 0;
      setIsHd(w >= 1280 && h >= 720);
    }, []);

    return (
      <div className={classes.mediaWrapper}>
        {!isGif && isHd && <span className={classes.hdBadge}>HD</span>}
        <video
          className={`${classes.messageMedia} ${className || ''}`}
          src={src}
          controls
          ref={videoRef}
          onLoadedMetadata={handleLoadedMetadata}
        />
      </div>
    );
  };

  useEffect(() => {

    async function fetchData() {

      const settings = await getAll(companyId);

      if (!settings) return;

      let settinglgpdDeleteMessage;
      let settingEnableLGPD;

      for (const [key, value] of Object.entries(settings)) {

        if (key === "lgpdDeleteMessage") settinglgpdDeleteMessage = value
        if (key === "enableLGPD") settingEnableLGPD = value
      }
      if (settingEnableLGPD === "enabled" && settinglgpdDeleteMessage === "enabled") {
        setLGPDDeleteMessage(true);
      }
    }
    fetchData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    dispatch({ type: "RESET" });
    setPageNumber(1);

    currentTicketId.current = activeTicketId;
    setUiReady(false);
    initialLoadingRef.current = true; // Reset ao trocar de ticket
  }, [activeTicketId, selectedQueuesMessage]);

  const [uiReady, setUiReady] = useState(false);
  const composerReadyRef = useRef(false);
  const initialLoadingRef = useRef(true); // Guard para polling durante carregamento inicial

  useEffect(() => {
    setLoading(true);
    
    const fetchMessages = async () => {
      if (!activeTicketId || activeTicketId === "undefined") {
        history.push("/tickets");
        return;
      }
      if (isNil(activeTicketId)) return;
      try {
        const { data } = await api.get("/messages/" + activeTicketId, {
          params: {
            pageNumber,
            selectedQueues: JSON.stringify(selectedQueuesMessage),
            markAsRead: readOnly ? "false" : "true",
          },
        });

        if (currentTicketId.current === activeTicketId) {
          dispatch({ type: "LOAD_MESSAGES", payload: data.messages });
          setHasMore(data.hasMore);
          setLoading(false);
          setLoadingMore(false);

          // Atualiza ref do UUID do ticket (usado para filtrar eventos)
          const ticketUuid = data?.ticket?.uuid || null;
          const ticketNumericId = data?.ticket?.id || null;
          const firstMsg = data?.messages?.[0];
          const firstMsgUuid = firstMsg?.ticket?.uuid || null;
          const newRoomId = ticketUuid || firstMsgUuid || null;
          
          // NOVO: Armazenar ID numérico real do ticket para comparação
          if (ticketNumericId) {
            currentTicketNumericId.current = ticketNumericId;
          }
          
          if (newRoomId) {
            currentRoomIdRef.current = newRoomId;
            // Join removido - Ticket/index.js já faz isso (evita duplicação)
          }
        }

        if (pageNumber === 1) {
          // Marca carregamento inicial como concluído
          setTimeout(() => {
            initialLoadingRef.current = false;
          }, 2000); // 2s após carregar mensagens, habilita polling
          
          // aguarda composer e layout
          const doReady = () => {
            scrollToBottom();
            setUiReady(true);
            if (!readOnly) {
              try { window.dispatchEvent(new Event('messages-ready')); } catch { }
            }
          };
          if (composerReadyRef.current) {
            setTimeout(doReady, 30);
          } else {
            // fallback: garante readiness mesmo sem evento
            setTimeout(doReady, 180);
          }
        }
      } catch (err) {
        setLoading(false);
        toastError(err);
        setLoadingMore(false);
      }
    };

    fetchMessages();
  }, [pageNumber, activeTicketId, selectedQueuesMessage, refreshCounter, readOnly]);

  // Listener para evento de refresh de mensagens (importação de histórico)
  useEffect(() => {
    const handleRefreshMessages = () => {
      // Incrementa counter para disparar o useEffect de busca
      setRefreshCounter(prev => prev + 1);
      setPageNumber(1);
    };

    window.addEventListener('refreshMessages', handleRefreshMessages);

    return () => {
      window.removeEventListener('refreshMessages', handleRefreshMessages);
    };
  }, [activeTicketId, selectedQueuesMessage]);

  // Garante que, quando o composer sinalizar que está pronto, a lista role ao final
  useEffect(() => {
    if (readOnly) return undefined;

    const onComposerReady = () => {
      composerReadyRef.current = true;
      setTimeout(() => {
        scrollToBottom();
        setUiReady(true);
        try { window.dispatchEvent(new Event('messages-ready')); } catch { }
      }, 60);
    };
    window.addEventListener('composer-ready', onComposerReady);
    return () => window.removeEventListener('composer-ready', onComposerReady);
  }, [readOnly]);

  useEffect(() => {
    if (!activeTicketId || activeTicketId === "undefined") {
      return;
    }

    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    const normalizedTicketId = safeTrim((activeTicketId ?? "").toString());
    const ticketUuidFromUrl = uuidRegex.test(normalizedTicketId) ? normalizedTicketId : null;
    // Se a rota já estiver em UUID, usamos isso como sala atual imediatamente
    if (ticketUuidFromUrl && !currentRoomIdRef.current) {
      currentRoomIdRef.current = ticketUuidFromUrl;
    }

    // Aguarda socket e user.companyId disponíveis
    if (!socket || typeof socket.on !== "function") {
      return;
    }
    if (!user || !user.companyId) {
      return;
    }

    const companyId = user.companyId;

    // Reforço de join na sala (o Ticket/index.js é o dono principal)
    const connectEventMessagesList = () => {
      try {
        const roomToJoin = safeTrim((currentRoomIdRef.current || ticketUuidFromUrl || "").toString());
        if (!roomToJoin || roomToJoin === "undefined") return;
        if (typeof socket.joinRoom === "function") {
          socket.joinRoom(roomToJoin);
        }
      } catch { }
    };

    const onAppMessageMessagesList = (data) => {
      try {
        const evtUuid = data?.message?.ticket?.uuid || data?.ticket?.uuid;
        const evtTicketId = data?.message?.ticketId || data?.ticket?.id;
        const hasUuid = Boolean(evtUuid);
        const currentUuid = safeTrim((currentRoomIdRef.current || ticketUuidFromUrl || "").toString());
        const urlIsUuid = Boolean(ticketUuidFromUrl);

        // CRÍTICO: Verificar se a mensagem pertence ao ticket atual
        // Suporta múltiplas conexões com tickets separados para o mesmo contato
        let shouldHandle = false;
        
        // 1. Se UUID bate, aceitar
        if (hasUuid && currentUuid && String(evtUuid) === String(currentUuid)) {
          shouldHandle = true;
        }
        // 2. Se ticketId numérico bate com o ticketId da URL (quando rota é numérica)
        else if (!urlIsUuid && evtTicketId && String(evtTicketId) === String(activeTicketId)) {
          shouldHandle = true;
        }
        // 3. Se a rota está em UUID, comparar ticketId numérico real
        else if (urlIsUuid && evtTicketId && currentTicketNumericId.current) {
          // Comparar ID numérico real do ticket atual com o ID da mensagem
          if (String(evtTicketId) === String(currentTicketNumericId.current)) {
            shouldHandle = true;
          }
        }

        if (!shouldHandle) {
          return;
        }

        if (data.action === "create") {
          dispatch({ type: "ADD_MESSAGE", payload: data.message });
          scrollToBottom();

          // Last Event ID: guardar ID da última mensagem recebida
          if (data.message?.id) {
            try {
              localStorage.setItem(`lastMessageId-${activeTicketId}`, String(data.message.id));
            } catch (e) { }
          }
        }

        if (data.action === "update") {
          // Se a mensagem foi deletada (isDeleted=true), remove do chat
          if (data.message?.isDeleted) {
            dispatch({ type: "DELETE_MESSAGE", payload: data.message.id });
          } else {
            dispatch({ type: "UPDATE_MESSAGE", payload: data.message });
          }
        }

        if (data.action === "delete") {
          dispatch({ type: "DELETE_MESSAGE", payload: data.messageId });
        }

        // Evento de marcação de leitura em massa (ex: quando usuário abre a conversa)
        if (data.action === "updateRead") {
          dispatch({ type: "MARK_ALL_READ", payload: { ticketId: data.ticketId } });
        }
      } catch (e) {
        // Silenciar erros de processamento de mensagens
      }
    };

    // Last Event ID: recuperar mensagens perdidas ao reconectar
    const recoverMissedMessages = () => {
      try {
        const lastMessageId = localStorage.getItem(`lastMessageId-${activeTicketId}`);
        if (lastMessageId && socket?.connected) {
          socket.emit("recoverMissedMessages", {
            ticketId: activeTicketId,
            lastMessageId: parseInt(lastMessageId, 10)
          }, (result) => {
            if (result?.success && result?.messages?.length > 0) {
              dispatch({ type: "ADD_MESSAGES", payload: result.messages });
              scrollToBottom();
              // Atualizar último ID
              const lastMsg = result.messages[result.messages.length - 1];
              if (lastMsg?.id) {
                localStorage.setItem(`lastMessageId-${activeTicketId}`, String(lastMsg.id));
              }
            }
          });
        }
      } catch (e) {
        // Silenciar erros de recuperação
      }
    };

    // Handler de conexão que também tenta recuperar mensagens perdidas
    const onConnectWithRecovery = () => {
      connectEventMessagesList();
      // Aguarda um pouco para garantir que entrou na sala antes de recuperar
      setTimeout(recoverMissedMessages, 1500);
    };

    socket.on("connect", onConnectWithRecovery);
    socket.on(`company-${companyId}-appMessage`, onAppMessageMessagesList);

    // Se já estiver conectado, entra na sala imediatamente
    try {
      if (socket && socket.connected) {
        onConnectWithRecovery();
      }
    } catch { }

    // Logs auxiliares de conexão (somente em debug)
    socket.on("disconnect", (reason) => {
      // silenciado
    });
    socket.on("reconnect", (attempt) => {
      // silenciado
    });
    socket.on("reconnect_attempt", (attempt) => {
      // silenciado
    });
    socket.on("connect_error", (err) => {
      // silenciado
    });

    return () => {
      // NÃO faz leaveRoom aqui - o Ticket/index.js é o dono da sala
      socket.off("connect", onConnectWithRecovery);
      socket.off(`company-${companyId}-appMessage`, onAppMessageMessagesList);
      socket.off("disconnect");
      socket.off("reconnect");
      socket.off("reconnect_attempt");
      socket.off("connect_error");
    };
  }, [activeTicketId, socket, user?.companyId]);

  // Phase 2 removida: o SocketWorker já faz rejoin automático no connect
  // e o Ticket/index.js é o dono principal da sala.

  // Phase 6: Polling Inteligente (Adaptativo) - ajusta frequência baseado no estado da conexão
  const lastMessageIdRef = useRef(null);
  const pollIntervalRef = useRef(null);
  const consecutiveFailsRef = useRef(0);

  useEffect(() => {
    if (!activeTicketId || activeTicketId === "undefined") return;

    const pollNewMessages = async () => {
      try {
        // GUARD: Não fazer polling durante carregamento inicial (primeiros 2s)
        if (initialLoadingRef.current) {
          return;
        }
        
        // Só faz polling se temos mensagens carregadas (para comparar)
        const currentMessages = messagesListDataRef.current;
        if (!currentMessages || currentMessages.length === 0) return;

        const lastKnownId = lastMessageIdRef.current || currentMessages[currentMessages.length - 1]?.id;

        const { data } = await api.get(`/messages/${activeTicketId}`, {
          params: {
            pageNumber: 1,
            selectedQueues: JSON.stringify(selectedQueuesMessage),
            markAsRead: readOnly ? "false" : "true",
          }
        });

        if (data?.messages?.length) {
          // Verificar se há mensagens novas que não temos
          const newMessages = data.messages.filter(
            (msg) => !messagesListDataRef.current.some((m) => m.id === msg.id)
          );

          if (newMessages.length > 0) {
            newMessages.forEach((msg) => {
              dispatch({ type: "ADD_MESSAGE", payload: msg });
            });
            scrollToBottom();

            // Guardar último ID para Last Event ID pattern
            const lastMsg = newMessages[newMessages.length - 1];
            if (lastMsg?.id) {
              localStorage.setItem(`lastMessageId-${activeTicketId}`, String(lastMsg.id));
            }
          }

          // Atualizar referência do último ID
          if (data.messages.length > 0) {
            lastMessageIdRef.current = data.messages[data.messages.length - 1]?.id;
          }
        }

        consecutiveFailsRef.current = 0; // Reset falhas após sucesso
      } catch (err) {
        consecutiveFailsRef.current++;
      }
    };

    // Polling Adaptativo: ajusta intervalo baseado no estado da conexão
    const setupAdaptivePolling = () => {
      // Limpa interval anterior
      if (pollIntervalRef.current) {
        clearInterval(pollIntervalRef.current);
      }

      // Determina intervalo baseado no estado - REDUZIDO para evitar sobrecarga
      let intervalMs = 120000; // Default: 2min (reduzido de 30s)

      if (!socket?.connected) {
        intervalMs = 30000; // 30s quando socket desconectado
      } else if (consecutiveFailsRef.current > 5) {
        intervalMs = 300000; // 5min após muitas falhas
      } else {
        intervalMs = 120000; // 2min padrão
      }

      pollIntervalRef.current = setInterval(pollNewMessages, intervalMs);
    };

    // Setup inicial
    setupAdaptivePolling();

    // Reconfigura quando estado do socket muda
    const onConnect = () => {
      setupAdaptivePolling();
    };

    const onDisconnect = () => {
      setupAdaptivePolling();
    };

    socket?.on("connect", onConnect);
    socket?.on("disconnect", onDisconnect);

    return () => {
      if (pollIntervalRef.current) {
        clearInterval(pollIntervalRef.current);
      }
      socket?.off("connect", onConnect);
      socket?.off("disconnect", onDisconnect);
    };
  }, [activeTicketId, selectedQueuesMessage, socket, readOnly]);

  const loadMore = () => {
    if (loadingMore) return;
    setLoadingMore(true);
    setPageNumber((prevPageNumber) => prevPageNumber + 1);
  };

  const scrollToBottom = () => {
    setTimeout(() => {
      if (lastMessageRef.current) {
        lastMessageRef.current.scrollIntoView({});
      }
    }, 100);
  };

  const handleScroll = (e) => {
    if (!hasMore) return;
    const { scrollTop } = e.currentTarget;

    if (scrollTop === 0) {
      if (messagesListRef.current) {
        messagesListRef.current.scrollTop = 1;
      }
    }

    if (loading) {
      return;
    }

    if (scrollTop < 50) {
      loadMore();
    }
  };

  const handleOpenMessageOptionsMenu = (e, message) => {
    if (readOnly) return;
    setAnchorEl(e.currentTarget);
    setSelectedMessage(message);
  };

  const handleCloseMessageOptionsMenu = (e) => {
    setAnchorEl(null);
  };

  const hanldeReplyMessage = (e, message) => {
    if (readOnly) return;
    setAnchorEl(null);
    setReplyingMessage(message);
  };

  const scrollToQuotedMessage = (quotedMessageId) => {
    const element = document.getElementById(`message-${quotedMessageId}`);
    if (element) {
      element.scrollIntoView({ behavior: 'smooth', block: 'center' });
      // Destacar brevemente a mensagem
      element.style.backgroundColor = 'rgba(37, 211, 102, 0.2)';
      setTimeout(() => {
        element.style.backgroundColor = '';
      }, 2000);
    } else {
      // Se não encontrou na tela atual, pode estar em outra página
      console.warn(`[scrollToQuotedMessage] Mensagem ${quotedMessageId} não encontrada na tela atual`);
    }
  };

  const checkMessageMedia = (message, linkPreviewData = null) => {
    if (message.mediaType === "locationMessage") {
      const locationParts = typeof message.body === "string"
        ? message.body.split("|").map(part => safeTrim(part))
        : [];

      const imageLocation = locationParts[0] || "";
      const linkLocation = locationParts[1] || "";
      const descriptionLocation = locationParts.length > 2
        ? locationParts.slice(2).join(" | ")
        : (typeof message.body === "string" ? safeTrim(message.body) : "");

      return <LocationPreview image={imageLocation} link={linkLocation} description={descriptionLocation} />
    } else if (message.mediaType === "contactMessage") {
      let array = message.body.split("\n");
      let obj = [];
      let contact = "";
      for (let index = 0; index < array.length; index++) {
        const v = array[index];
        let values = v.split(":");
        for (let ind = 0; ind < values.length; ind++) {
          if (values[ind].indexOf("+") !== -1) {
            obj.push({ number: values[ind] });
          }
          if (values[ind].indexOf("FN") !== -1) {
            contact = values[ind + 1];
          }
        }
      }
      return <VcardPreview contact={contact} numbers={obj[0]?.number} queueId={message?.ticket?.queueId} whatsappId={message?.ticket?.whatsappId} />
    } else if (linkPreviewData) {
      return (
        <AdMetaPreview
          image={linkPreviewData.image}
          sourceUrl={linkPreviewData.sourceUrl}
          title={linkPreviewData.title}
          body={linkPreviewData.body}
        />
      );
    } else if (message.mediaType === "sticker" || message.mediaType === "gif") {
      // Stickers e GIFs - exibir como imagem animada sem fundo
      return (
        <img
          src={message.mediaUrl}
          alt=""
          className={classes.stickerMedia}
        />
      );
    } else if (message.mediaType === "reactionMessage") {
      // Reações - exibir emoji grande
      return (
        <span style={{ fontSize: 32 }}>
          {message.body}
        </span>
      );
    } else if (message.mediaType === "image") {
      return (
        <LazyMedia threshold={0.01} rootMargin="100px">
          <div className={classes.mediaWrapper} style={{ cursor: "pointer" }} onClick={() => !message._pendingMedia && handleOpenMediaModal(message)}>
            <ModalImageCors imageUrl={message.mediaUrl} disableModal />
            {message._pendingMedia && (
              <div className={classes.mediaLoadingOverlay}>
                <CircularProgress size={40} style={{ color: '#fff' }} />
              </div>
            )}
          </div>
        </LazyMedia>
      );
    } else if (message.mediaType === "audio" || message.mediaType === "ptt" || message.mediaType === "audioMessage") {
      const persistedText = message?.audioTranscription;
      const transcription = transcriptions[message.id];
      const transcriptionText = transcription?.text || persistedText || "";
      return (
        <LazyMedia threshold={0.01} rootMargin="50px">
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, width: '100%' }}>
            <AudioModal url={message.mediaUrl} contact={getAvatarContactForMessage(message, message?.ticket?.contact)} fromMe={message.fromMe} />

            {/* Botão de transcrição */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginTop: 4 }}>
              <Button
                size="small"
                variant="text"
                color="primary"
                startIcon={transcription?.loading ? <CircularProgress size={14} /> : <RecordVoiceOver fontSize="small" />}
                onClick={() => handleTranscribeAudio(message)}
                disabled={transcription?.loading || !!transcription?.text}
                style={{ fontSize: 11, padding: '2px 8px', minWidth: 'auto' }}
              >
                {transcription?.loading ? "Transcrevendo..." : transcription?.text ? "Transcrito" : "Transcrever"}
              </Button>
            </div>

            {/* Exibir transcrição */}
            {transcriptionText && (
              <div style={{
                backgroundColor: 'rgba(0,0,0,0.05)',
                borderRadius: 4,
                padding: '6px 8px',
                fontSize: 14,
                fontStyle: 'normal',
                width: '100%',
                wordBreak: 'break-word'
              }}>
                {transcriptionText}
              </div>
            )}

            {/* Exibir erro */}
            {transcription?.error && (
              <div style={{
                color: '#d32f2f',
                fontSize: 11,
                padding: '4px 8px'
              }}>
                ⚠️ {transcription.error}
              </div>
            )}
          </div>
        </LazyMedia>
      );
    } else if (message.mediaType === "video") {
      return (
        <LazyMedia threshold={0.01} rootMargin="100px">
          <div className={classes.mediaWrapper} onClick={(e) => { e.preventDefault(); !message._pendingMedia && handleOpenMediaModal(message); }} style={{ display: 'inline-block', cursor: 'pointer' }}>
            <VideoWithHdBadge
              className={classes.messageMedia}
              src={message.mediaUrl}
              isGif={/\.gif(\?.*)?$/i.test(message.mediaUrl || "")}
            />
            {message._pendingMedia && (
              <div className={classes.mediaLoadingOverlay}>
                <CircularProgress size={40} style={{ color: '#fff' }} />
              </div>
            )}
          </div>
        </LazyMedia>
      );
    } else if (message.mediaType === "application" || message.mediaType === "document") {
      const isPdf = /\.pdf($|\?)/i.test(message.mediaUrl || "");
      const pdfThumbUrl = isPdf && message.mediaUrl
        ? message.mediaUrl.replace(/(\.pdf)(\?.*)?$/i, '-thumb.png$2')
        : null;
      const pdfThumbUrlAlt = isPdf && message.mediaUrl
        ? message.mediaUrl.replace(/(\.pdf)(\?.*)?$/i, '-thumb.1.png$2')
        : null;

      const cleanName = getCleanFileName(message.mediaUrl, message._fileName || 'arquivo');
      const ext = (cleanName.split('.').pop() || 'FILE').toUpperCase();
      // _fileSize = otimístico (frontend), mediaFileSize = persistido (backend)
      const fileSize = formatFileSize(message._fileSize || message.mediaFileSize);
      const displayName = cleanName.length > 40 ? cleanName.substring(0, 37) + '...' : cleanName;

      return (
        <div style={{ position: 'relative', width: 280 }}>
          {/* Thumbnail da primeira página (só para PDF) - metade superior estilo WhatsApp */}
          {isPdf && pdfThumbUrl && (
            <div
              onClick={(e) => { e.preventDefault(); !message._pendingMedia && setPdfDialog({ open: true, url: message.mediaUrl }); }}
              style={{ 
                cursor: 'pointer', 
                height: 160, // Metade do card
                overflow: 'hidden',
                borderRadius: '8px 8px 0 0',
                backgroundColor: '#f5f5f5',
              }}
            >
              <img
                src={pdfThumbUrl}
                alt="PDF preview"
                style={{ 
                  width: '100%', 
                  height: '100%',
                  objectFit: 'cover',
                  objectPosition: 'top center',
                }}
                data-fallback-step="0"
                onError={(e) => {
                  const el = e.currentTarget;
                  const step = Number(el.dataset.fallbackStep || "0");
                  if (step === 0 && pdfThumbUrlAlt) {
                    el.src = pdfThumbUrlAlt;
                    el.dataset.fallbackStep = "1";
                  } else {
                    el.style.display = "none";
                  }
                }}
              />
            </div>
          )}
          {/* Card de informações do arquivo - parte inferior */}
          <div style={{
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            padding: '10px 12px',
            background: message.fromMe ? 'rgba(0,0,0,0.06)' : 'rgba(0,0,0,0.04)',
            borderRadius: isPdf && pdfThumbUrl ? '0 0 8px 8px' : 8,
          }}>
            {/* Ícone do tipo de arquivo */}
            <div style={{
              width: 40, height: 40,
              background: '#e53935',
              borderRadius: 4,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}>
              <span style={{ color: 'white', fontSize: 12, fontWeight: 700 }}>{ext}</span>
            </div>
            {/* Nome + metadados */}
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{
                fontSize: 14,
                fontWeight: 500,
                color: 'inherit',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                lineHeight: 1.3,
              }}>
                {displayName}
              </div>
              <div style={{ fontSize: 12, color: '#888', marginTop: 2 }}>
                {fileSize ? `PDF · ${fileSize}` : 'PDF'}
              </div>
            </div>
          </div>
          {/* Botões Abrir / Salvar como */}
          {!message._pendingMedia && (
            <div style={{
              display: 'flex',
              borderTop: '1px solid rgba(0,0,0,0.08)',
            }}>
              <Button
                size="small"
                style={{ flex: 1, borderRadius: 0, fontSize: 13, textTransform: 'none', color: '#1976d2' }}
                onClick={(e) => { e.preventDefault(); window.open(message.mediaUrl, '_blank'); }}
              >
                Abrir
              </Button>
              <div style={{ width: 1, background: 'rgba(0,0,0,0.08)' }} />
              <Button
                size="small"
                style={{ flex: 1, borderRadius: 0, fontSize: 13, textTransform: 'none', color: '#1976d2' }}
                onClick={(e) => { e.preventDefault(); handleDirectDownload(message.mediaUrl); }}
              >
                Salvar como...
              </Button>
            </div>
          )}
          {message._pendingMedia && (
            <div className={classes.mediaLoadingOverlay}>
              <CircularProgress size={40} style={{ color: '#fff' }} />
            </div>
          )}
        </div>
      );
    } else {
      return null;
    }
  };

  // Filtra mensagens de reação e agrupa + adiciona mensagens otimísticas
  const { filteredMessages, messageReactions } = React.useMemo(() => {
    const reactions = {};
    const filtered = [];

    // Safety check
    if (!messagesList) return { filteredMessages: [], messageReactions: {} };

    // Pré-cache do createdAt time para evitar new Date() no loop de ordenação subsequente
    messagesList.forEach((msg) => {
      if (!msg._createdAtTime) {
        msg._createdAtTime = new Date(msg.createdAt).getTime();
      }

      // Suporte ANTIGO: reactionMessage como mensagem separada
      if (msg.mediaType === "reactionMessage") {
        if (msg.quotedMsgId) {
          if (!reactions[msg.quotedMsgId]) {
            reactions[msg.quotedMsgId] = [];
          }
          const isDuplicate = reactions[msg.quotedMsgId].some(
            r => r.body === msg.body && r.participant === msg.participant
          );
          if (!isDuplicate) {
            reactions[msg.quotedMsgId].push(msg);
          }
        }
      } else {
        // Suporte NOVO: campo reactions (JSONB) do Baileys v7
        if (msg.reactions && Array.isArray(msg.reactions) && msg.reactions.length > 0) {
          if (!reactions[msg.id]) {
            reactions[msg.id] = [];
          }
          msg.reactions.forEach(reaction => {
            const isDuplicate = reactions[msg.id].some(
              r => r.body === reaction.emoji
            );
            if (!isDuplicate) {
              reactions[msg.id].push({
                body: reaction.emoji,
                fromMe: reaction.fromMe,
                participant: reaction.fromMe ? 'Você' : 'Contato'
              });
            }
          });
        }
        
        filtered.push(msg);
      }
    });

    // Adiciona mensagens otimísticas ao final (ainda não confirmadas pelo servidor)
    const optimisticMsgs = getOptimisticMessages ? getOptimisticMessages(activeTicketId) : [];
    if (optimisticMsgs && optimisticMsgs.length > 0) {
      const existingIds = new Set(filtered.map(m => m.id));
      optimisticMsgs.forEach(optMsg => {
        if (!existingIds.has(optMsg.id)) {
          if (!optMsg._createdAtTime) {
            optMsg._createdAtTime = new Date(optMsg.createdAt).getTime();
          }
          filtered.push(optMsg);
        }
      });
    }

    // Ordena mensagens usando o tempo pré-calculado
    filtered.sort((a, b) => a._createdAtTime - b._createdAtTime);

    return { filteredMessages: filtered, messageReactions: reactions };
  }, [messagesList, activeTicketId, getOptimisticMessages]);

  const renderMessageAck = (message) => {
    // Mensagem com falha de envio
    if (message._failed || message.ack === -1) {
      return (
        <span style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <AccessTime fontSize="small" className={classes.ackIcons} style={{ color: '#f44336' }} />
          <span style={{ fontSize: 10, color: '#f44336' }}>Falhou</span>
        </span>
      );
    }
    // Mensagem pendente (enviando) - inclui mensagens otimísticas com _pendingMedia
    if (message.ack === 0 || message._pending || message._pendingMedia) {
      return <AccessTime fontSize="small" className={classes.ackIcons} />;
    } else if (message.ack === 1) {
      return <Done fontSize="small" className={classes.ackIcons} />;
    } else if (message.ack === 2) {
      return <DoneAll fontSize="small" className={classes.ackIcons} />;
    } else if (message.ack === 3 || message.ack === 4) {
      return <DoneAll fontSize="small" className={message.mediaType === "audio" ? classes.ackPlayedIcon : classes.ackDoneAllIcon} />;
    } else if (message.ack === 5) {
      return <DoneAll fontSize="small" className={classes.ackDoneAllIcon} />
    }
  };

  const renderDailyTimestamps = (message, index) => {
    const today = format(new Date(), "dd/MM/yyyy")

    if (index === 0) {
      return (
        <span
          className={classes.dailyTimestamp}
          key={`timestamp-${message.id}`}
        >
          <div className={classes.dailyTimestampText}>
            {today === format(parseISO(filteredMessages[index].createdAt), "dd/MM/yyyy") ? "HOJE" : format(parseISO(filteredMessages[index].createdAt), "dd/MM/yyyy")}
          </div>
        </span>
      );
    } else if (index < filteredMessages.length - 1) {
      let messageDay = parseISO(filteredMessages[index].createdAt);
      let previousMessageDay = parseISO(filteredMessages[index - 1].createdAt);

      if (!isSameDay(messageDay, previousMessageDay)) {
        return (
          <span
            className={classes.dailyTimestamp}
            key={`timestamp-${message.id}`}
          >
            <div className={classes.dailyTimestampText}>
              {today === format(parseISO(filteredMessages[index].createdAt), "dd/MM/yyyy") ? "HOJE" : format(parseISO(filteredMessages[index].createdAt), "dd/MM/yyyy")}
            </div>
          </span>
        );
      }
    } else if (index === filteredMessages.length - 1) {
      return (
        <div
          key={`ref-${message.id}`}
          ref={lastMessageRef}
          style={{ float: "left", clear: "both" }}
        />
      );
    }
  };


  // Verificar se é API Oficial e se a janela está fechada
  const [ticketData, setTicketData] = useState(ticketDataOverride || null);
  const [windowClosedOverride, setWindowClosedOverride] = useState(null);
  const [groupParticipantsMap, setGroupParticipantsMap] = useState({});
  
  // Buscar dados do ticket
  useEffect(() => {
    if (ticketDataOverride) {
      setTicketData(ticketDataOverride);
      return;
    }

    if (readOnly) {
      return;
    }

    const fetchTicketData = async () => {
      if (!activeTicketId || activeTicketId === "undefined") return;
      try {
        const { data } = await api.get("/tickets/u/" + activeTicketId);
        setTicketData(data);
      } catch (err) {
        // Silenciar erro
      }
    };
    fetchTicketData();
  }, [activeTicketId, readOnly, ticketDataOverride]);

  useEffect(() => {
    if (!isGroup || !ticketData?.contact?.id) {
      setGroupParticipantsMap({});
      return;
    }

    let active = true;

    const fetchGroupParticipants = async () => {
      try {
        const { data } = await api.get(`/groups/${ticketData.contact.id}/participants`);
        if (!active || !Array.isArray(data?.participants)) {
          return;
        }

        const nextMap = {};
        data.participants.forEach((participant) => {
          const avatarUrl =
            participant?.urlPicture ||
            participant?.profilePicUrl ||
            participant?.imgUrlBaileys ||
            null;

          const participantContact = {
            id: participant?.contactId || participant?.id,
            name: participant?.name,
            number: participant?.number,
            urlPicture: avatarUrl,
            profilePicUrl: participant?.profilePicUrl || participant?.imgUrlBaileys || avatarUrl,
          };

          if (participant?.id) {
            nextMap[participant.id] = participantContact;
          }

          if (participant?.contactId) {
            nextMap[`contact:${participant.contactId}`] = participantContact;
          }

          if (participant?.number) {
            nextMap[participant.number] = participantContact;
          }
        });

        setGroupParticipantsMap(nextMap);
      } catch (error) {
        setGroupParticipantsMap({});
      }
    };

    fetchGroupParticipants();

    return () => {
      active = false;
    };
  }, [isGroup, ticketData?.contact?.id]);

  // Declarar isOfficialChannel ANTES dos useEffects que o usam
  const isOfficialChannel = ticketData?.whatsapp?.channelType === "official";

  // Detectar mensagens do contato em tempo real para abrir a janela
  useEffect(() => {
    if (!isOfficialChannel) return;
    
    // Procura mensagens recebidas nas últimas 24h
    const hasRecentContactMessage = filteredMessages.some(msg => {
      if (msg.fromMe) return false;
      const msgTime = new Date(msg.createdAt).getTime();
      const now = new Date().getTime();
      const hours24 = 24 * 60 * 60 * 1000;
      return (now - msgTime) < hours24;
    });
    
    // Se recebeu mensagem recente do contato, abre a janela
    if (hasRecentContactMessage) {
      setWindowClosedOverride(false);
    } else {
      setWindowClosedOverride(null); // Reseta para usar valor do ticketData
    }
  }, [filteredMessages, isOfficialChannel]);
  
  const isWindowClosed = useMemo(() => {
    if (!isOfficialChannel) return false;
    // Se há override (mensagem do contato recebida), usa ele
    if (windowClosedOverride !== null) return windowClosedOverride;
    // Senão, usa a lógica original baseada no sessionWindowExpiresAt
    const expiresAt = ticketData?.sessionWindowExpiresAt;
    if (!expiresAt) return true;
    return new Date().getTime() > new Date(expiresAt).getTime();
  }, [isOfficialChannel, ticketData, windowClosedOverride]);

  // Verificar se template foi enviado nas últimas 24h
  const isTemplateSentRecently = useMemo(() => {
    if (!isOfficialChannel || !isWindowClosed) return false;
    
    // Verifica no ticketData
    const lastTemplateSentAt = ticketData?.lastTemplateSentAt;
    if (lastTemplateSentAt) {
      const now = new Date().getTime();
      const sentAt = new Date(lastTemplateSentAt).getTime();
      const hours24 = 24 * 60 * 60 * 1000;
      if ((now - sentAt) < hours24) return true;
    }
    
    // Verifica nas mensagens do ticket (template enviado manualmente ou campanha)
    const hasRecentTemplateMessage = filteredMessages.some(msg => {
      if (!msg.fromMe) return false;
      // Verifica se é template ou campanha enviada nas últimas 24h
      const isTemplate = msg.mediaType === "template" || msg.isCampaign === true;
      if (!isTemplate) return false;
      const msgTime = new Date(msg.createdAt).getTime();
      const now = new Date().getTime();
      const hours24 = 24 * 60 * 60 * 1000;
      return (now - msgTime) < hours24;
    });
    
    return hasRecentTemplateMessage;
  }, [isOfficialChannel, isWindowClosed, ticketData, filteredMessages]);

  const renderTicketsSeparator = (message, index) => {
    let lastTicket = filteredMessages[index - 1]?.ticketId;
    let currentTicket = message.ticketId;

    if (lastTicket !== currentTicket && lastTicket !== undefined) {
      // Obter nome do usuário que atendeu o ticket
      const userName = message?.ticket?.user?.name || user?.name || "Sem Atendente";
      
      if (message?.ticket?.queue) {
        return (
          <span
            className={classes.currentTick}
            key={`timestamp-${message.id}a`}
            style={{
              display: 'flex',
              width: '95%',
              margin: '15px auto',
              padding: '12px',
              borderRadius: '8px',
              justifyContent: 'center',
              alignItems: 'center',
            }}
          >
            <div className={classes.currentTickContent}>
              <div
                className={classes.currentTicktText}
                style={{ 
                  color: message?.ticket?.queue?.color || "#666",
                  fontWeight: 'bold',
                  fontSize: '13px'
                }}
              >
                #{message?.ticketId} | {message?.ticket?.queue?.name} | {userName}
              </div>
              <div className={classes.currentTickSubText} style={{ fontSize: '11px', color: '#666' }}>
                {format(parseISO(message?.ticket?.createdAt || message.createdAt), "dd/MM/yy - HH'h'mm")}
              </div>
            </div>

          </span>
        );
      } else {
        return (
          <span
            className={classes.currentTick}
            key={`timestamp-${message.id}b`}
            style={{
              display: 'flex',
              width: '95%',
              margin: '15px auto',
              //backgroundColor: 'rgba(0, 0, 0, 0.05)',
              padding: '12px',
              borderRadius: '8px',
              justifyContent: 'center',
              alignItems: 'center',
              //border: '2px solid #999'
            }}
          >
            <div className={classes.currentTickContent}>
              <div
                className={classes.currentTicktText}
                style={{ color: "#666", fontWeight: 'bold', fontSize: '13px' }}
              >
                #{message.ticketId} | {i18n.t("ticketsList.noQueue")} | {userName}
              </div>
              <div className={classes.currentTickSubText} style={{ fontSize: '11px', color: '#666' }}>
                {format(parseISO(message?.ticket?.createdAt || message.createdAt), "dd/MM/yyyy HH:mm")}
              </div>
            </div>

          </span>
        );
      }
    }

  };

  const renderMessageDivider = (message, index) => {
    if (index < filteredMessages.length && index > 0) {
      let messageUser = filteredMessages[index].fromMe;
      let previousMessageUser = filteredMessages[index - 1].fromMe;
      if (messageUser !== previousMessageUser) {
        return (

          <span style={{ marginTop: 16 }} key={`divider-${message.id}`}></span>
        );
      }
    }
  };

  const renderQuotedMessage = (message) => {
    console.log('[renderQuotedMessage] Chamado para mensagem:', {
      messageId: message.id,
      hasQuotedMsg: !!message.quotedMsg,
      quotedMsgId: message.quotedMsgId,
      quotedMsg: message.quotedMsg ? {
        id: message.quotedMsg.id,
        body: message.quotedMsg.body?.substring(0, 50),
        mediaType: message.quotedMsg.mediaType,
        fromMe: message.quotedMsg.fromMe,
        mediaUrl: message.quotedMsg.mediaUrl
      } : null
    });

    return (
      <div
        className={clsx(classes.quotedContainerLeft, {
          [classes.quotedContainerRight]: message.fromMe,
        })}
        onClick={() => scrollToQuotedMessage(message.quotedMsg.id)}
        style={{ cursor: 'pointer' }}
        title="Clique para ir até a mensagem"
      >
        <span
          className={clsx(classes.quotedSideColorLeft, {
            [classes.quotedSideColorRight]: message.quotedMsg?.fromMe,
          })}
        ></span>
        <div className={classes.quotedMsg}>
          <span className={classes.quotedContactName}>
            {message.quotedMsg?.fromMe 
              ? "Você" 
              : (message.quotedMsg?.contact?.name || message.quotedMsg?.senderName || "Contato")}
          </span>

          {(() => {
            if (message.quotedMsg.mediaType === "audio") {
              console.log('[renderQuotedMessage] Renderizando áudio citado:', {
                mediaUrl: message.quotedMsg.mediaUrl,
                mediaType: message.quotedMsg.mediaType
              });
              return (
                <div className={classes.downloadMedia}>
                  <AudioModal url={message.quotedMsg.mediaUrl} contact={getAvatarContactForMessage(message.quotedMsg, message?.ticket?.contact)} fromMe={message.quotedMsg?.fromMe} />
                </div>
              );
            }
            return null;
          })()}
          {(() => {
            if (message.quotedMsg.mediaType === "video") {
              console.log('[renderQuotedMessage] Renderizando vídeo citado:', {
                mediaUrl: message.quotedMsg.mediaUrl,
                mediaType: message.quotedMsg.mediaType
              });
              return (
                <VideoWithHdBadge
                  className={classes.messageMedia}
                  src={message.quotedMsg.mediaUrl}
                  isGif={/\.gif(\?.*)?$/i.test(message.quotedMsg.mediaUrl || "")}
                />
              );
            }
            return null;
          })()}
          {message.quotedMsg.mediaType === "contactMessage"
            && (
              "Contato"
            )
          }
          {(() => {
            if (message.quotedMsg.mediaType === "application" && /\.pdf($|\?)/i.test(message.quotedMsg.mediaUrl)) {
              console.log('[renderQuotedMessage] Renderizando PDF citado:', {
                mediaUrl: message.quotedMsg.mediaUrl,
                mediaType: message.quotedMsg.mediaType
              });
              return (
                <div className={classes.fileFrame} onClick={(e) => { e.preventDefault(); setPdfDialog({ open: true, url: message.quotedMsg.mediaUrl }); }} style={{ cursor: 'pointer' }}>
                  <div>
                    <div style={{ fontWeight: 700, fontSize: 14 }}>PDF</div>
                    <div className={classes.fileName}>{getFileNameFromUrl(message.quotedMsg.mediaUrl) || 'arquivo.pdf'}</div>
                    <Button
                      startIcon={<GetApp />}
                      variant="outlined"
                      href={message.quotedMsg.mediaUrl}
                      onClick={(e) => { e.preventDefault(); handleDirectDownload(message.quotedMsg.mediaUrl); }}
                    >
                      Baixar
                    </Button>
                  </div>
                </div>
              );
            }
            return null;
          })()}
          {(() => {
            if (message.quotedMsg.mediaType === "application" && !/\.pdf($|\?)/i.test(message.quotedMsg.mediaUrl)) {
              console.log('[renderQuotedMessage] Renderizando arquivo citado:', {
                mediaUrl: message.quotedMsg.mediaUrl,
                mediaType: message.quotedMsg.mediaType
              });
              return (
                <div className={classes.downloadMedia}>
                  <Button
                    startIcon={<GetApp />}
                    variant="outlined"
                    href={message.quotedMsg.mediaUrl}
                    onClick={(e) => { e.preventDefault(); handleDirectDownload(message.quotedMsg.mediaUrl); }}
                  >
                    Download
                  </Button>
                </div>
              );
            }
            return null;
          })()}

          {(() => {
            if (message.quotedMsg.mediaType === "image") {
              console.log('[renderQuotedMessage] Renderizando imagem citada:', {
                mediaUrl: message.quotedMsg.mediaUrl,
                mediaType: message.quotedMsg.mediaType
              });
              return <ModalImageCors imageUrl={message.quotedMsg.mediaUrl} />;
            }
            return null;
          })()}
          
          {message.quotedMsg.mediaType !== "image" && 
           message.quotedMsg.mediaType !== "audio" && 
           message.quotedMsg.mediaType !== "video" && 
           message.quotedMsg.mediaType !== "application" && 
           message.quotedMsg.mediaType !== "contactMessage" && 
           message.quotedMsg?.body && (
            <div style={{ whiteSpace: "pre-wrap" }}>{message.quotedMsg.body}</div>
          )}


        </div>
      </div>
    );
  };

  const handleDrag = event => {
    if (readOnly) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.type === "dragenter" || event.type === "dragover") {
      setDragActive(true);
    } else if (event.type === "dragleave") {
      setDragActive(false);
    }
  }

  const isYouTubeLink = (url) => {
    const youtubeRegex = /(?:youtube\.com\/(?:[^\/\n\s]+\/\S+\/|(?:v|e(?:mbed)?)\/|\S*?[?&]v=)|youtu\.be\/)([a-zA-Z0-9_-]{11})/;
    return youtubeRegex.test(url);
  };

  const urlRegex = /https?:\/\/[^\s]+/gi;
  const extractFirstUrl = (text = "") => {
    try {
      const m = text.match(urlRegex);
      return m && m.length ? m[0] : "";
    } catch { return ""; }
  };

  const handleDrop = event => {
    if (readOnly) return;
    event.preventDefault();
    event.stopPropagation();
    setDragActive(false);
    if (event.dataTransfer.files && event.dataTransfer.files[0]) {
      if (onDrop) {
        onDrop(event.dataTransfer.files);
      }
    }
  }
  const xmlRegex = /<([^>]+)>/g;
  const boldRegex = /\*(.*?)\*/g;

  const formatXml = (xmlString) => {
    if (boldRegex.test(xmlString)) {
      xmlString = xmlString.replace(boldRegex, "**$1**");
    }
    return xmlString;
  };

  // Verifica se a mensagem tem botões no dataJson
  const hasButtonsInDataJson = (message) => {
    if (!message?.dataJson) return false;
    try {
      const data = typeof message.dataJson === "string"
        ? JSON.parse(message.dataJson)
        : message.dataJson;
      return !!(
        data?.preview?.buttons?.length ||
        data?.preview?.rows?.length ||
        data?.message?.buttonsMessage?.buttons?.length ||
        data?.message?.interactiveMessage?.nativeFlowMessage?.buttons?.length ||
        data?.message?.viewOnceMessage?.message?.interactiveMessage?.nativeFlowMessage?.buttons?.length ||
        data?.message?.listMessage?.sections?.length
      );
    } catch {
      return false;
    }
  };

  // Limpa o corpo da mensagem removendo marcadores de botão quando há botões visuais
  const cleanButtonMarkers = (body, message) => {
    if (!hasButtonsInDataJson(message)) return body;
    // Remove [BUTTON], [BOTOES], [LIST] e linhas numeradas de opções
    let cleaned = (body || "")
      .replace(/^\[BUTTON\]\s*/i, "")
      .replace(/^\[BOTOES\]\s*/i, "")
      .replace(/^\[LIST\]\s*/i, "")
      .replace(/\n\*?\d+\*?\s*-\s*[^\n]+/g, "") // Remove linhas tipo "1 - Opção"
      .replace(/\s+$/, "");
    return cleaned;
  };

  const renderMessages = () => {
    if (!filteredMessages || filteredMessages.length === 0) {
      return <div>Diga olá para seu novo contato!</div>;
    }
    const view = filteredMessages.map((message, index) => {
      if (message.mediaType === "call_log") {
        return (
          <React.Fragment key={message.id}>
            {renderDailyTimestamps(message, index)}
            {renderTicketsSeparator(message, index)}
            {renderMessageDivider(message, index)}
            <div className={classes.messageCenter}>
              {isGroup && (<span className={classes.messageContactName}>{message.contact?.name}</span>)}
              <div>
                <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 17" width="20" height="17"><path fill="#df3333" d="M18.2 12.1c-1.5-1.8-5-2.7-8.2-2.7s-6.7 1-8.2 2.7c-.7.8-.3 2.3.2 2.8.2.2.3.3.5.3 1.4 0 3.6-.7 3.6-.7.5-.2.8-.5.8-1v-1.3c.7-1.2 5.4-1.2 6.4-.1l.1.1v1.3c0 .2.1.4.2.6.1.2.3.3.5.4 0 0 2.2.7 3.6.7.2 0 1.4-2 .5-3.1zM5.4 3.2l4.7 4.6 5.8-5.7-.9-.8L10.1 6 6.4 2.3h2.5V1H4.1v4.8h1.3V3.2z"></path></svg>
                <span>{i18n.t("ticketsList.missedCall")} {format(parseISO(message.createdAt), "HH:mm")}</span>
              </div>
            </div>
          </React.Fragment>
        );
      }

      const isLeft = !message.fromMe;
      const isSticker = message.mediaType === "sticker" || message.mediaType === "gif";
      // Verifica se é mensagem de campanha (ticket status = 'campaign' e enviada pelo sistema)
      const isCampaignMessage = message.fromMe && message.ticket?.status === "campaign";
      // Verifica se é mensagem de template (mediaType = template ou flag isCampaign na mensagem)
      const isTemplateMessage = message.fromMe && (message.mediaType === "template" || message.isCampaign === true) && !isCampaignMessage;
      const linkPreviewData = extractLinkPreviewData(message);
      const renderableBody = getRenderableMessageBody(message, linkPreviewData);
      const renderableBodyTrim = safeTrim(renderableBody || "");
      
      // Determina qual classe aplicar
      let bubbleClassName;
      if (isSticker) {
        bubbleClassName = isLeft ? classes.messageStickerLeft : classes.messageStickerRight;
      } else if (isLeft) {
        bubbleClassName = classes.messageLeft;
      } else if (isCampaignMessage) {
        bubbleClassName = classes.messageCampaign;
      } else if (isTemplateMessage) {
        bubbleClassName = classes.messageTemplate;
      } else if (message.isPrivate) {
        bubbleClassName = classes.messageRightPrivate;
      } else {
        bubbleClassName = classes.messageRight;
      }
      
      const bubbleClass = clsx(
        bubbleClassName,
        { [isLeft ? classes.messageLeftAudio : classes.messageRightAudio]: ["audio", "ptt", "audioMessage"].includes(message.mediaType) }
      );
      
      // Verifica se a mensagem está selecionada
      const isMessageSelected = !readOnly && showSelectMessageCheckbox && selectedMessages.some((m) => m.id === message.id);

      return (
        <React.Fragment key={message.id}>
          {renderDailyTimestamps(message, index)}
          {renderTicketsSeparator(message, index)}
          {renderMessageDivider(message, index)}
          <div
            id={`message-${message.id}`}
            className={clsx(
              classes.messageRowWrapper,
              { [classes.messageRowWrapperSelected]: isMessageSelected }
            )}
          >
            {!readOnly && showSelectMessageCheckbox && (
              <div className={classes.messageRowCheckbox}>
                <SelectMessageCheckbox message={message} />
              </div>
            )}

            {isGroup && !message.fromMe && (
              <LazyContactAvatar
                contact={getAvatarContactForMessage(message)}
                enableRealtimeFetch={false}
                className={classes.messageAvatar}
                style={{ backgroundColor: getParticipantColor(message), color: "#fff" }}
              />
            )}

            <div className={classes.messageRowContent}>
              <div
                className={bubbleClass}
                title={message.queueId && message.queue?.name}
                onDoubleClick={readOnly ? undefined : (e) => hanldeReplyMessage(e, message)}
              >
                {/* Badge de megafone para mensagens de campanha */}
                {isCampaignMessage && (
                  <div className={classes.campaignBadge} title="Mensagem de campanha">
                    📢
                  </div>
                )}

                {/* Badge de template para mensagens de template */}
                {isTemplateMessage && (
                  <div className={classes.templateBadge} title="Mensagem de template">
                    📄
                  </div>
                )}

                {!readOnly && (
                  <IconButton
                    variant="contained"
                    size="small"
                    id="messageActionsButton"
                    disabled={message.isDeleted}
                    className={classes.messageActionsButton}
                    onClick={(e) => handleOpenMessageOptionsMenu(e, message)}
                  >
                    <ExpandMore />
                  </IconButton>
                )}

                {/* Nome do remetente em mensagens de grupo */}
                {isGroup && !message.fromMe && (
                  <span className={classes.messageContactName} style={{ color: getParticipantColor(message) }}>
                    {(() => {
                      // Em grupos: priorizar senderName (pushName do WhatsApp) ou nome do contato individual
                      // Evitar mostrar o nome do grupo como remetente
                      const contactName = message.contact?.name;
                      const isContactGroup = message.contact?.isGroup;
                      const senderName = message.senderName;
                      const participant = message.participant;
                      // Se o contact é o próprio grupo, não usar seu nome como remetente
                      if (senderName) return senderName;
                      if (contactName && !isContactGroup) return contactName;
                      if (participant) return participant.replace(/@.*/, "");
                      return "Participante";
                    })()}
                  </span>
                )}

                {/* Reação em bolha sobreposta - busca reações que têm esta mensagem como alvo (quotedMsgId) */}
                {messageReactions[message.id] && messageReactions[message.id].length > 0 && (
                  <div className={classes.messageReaction}>
                    {messageReactions[message.id].map((reaction, rIndex) => (
                      <span key={rIndex} className={classes.messageReactionSpan}>{reaction.body}</span>
                    ))}
                  </div>
                )}

                {(message.mediaUrl || message.mediaType === "locationMessage" || message.mediaType === "contactMessage" || message.mediaType === "template" || linkPreviewData) && checkMessageMedia(message, linkPreviewData)}

                <div className={clsx(
                  classes.textContentItem,
                  {
                    [classes.textContentItemDeleted]: message.isDeleted,
                    [classes.textContentItemCompact]: (
                      // PDFs: compacta quando body == nome do arquivo
                      (message.mediaType === "application" && /\.pdf($|\?)/i.test(message.mediaUrl || "") &&
                        safeTrim(getFileNameFromUrl(message.mediaUrl) || "") === renderableBodyTrim)
                      ||
                      // Imagens/Vídeos: compacta quando não há legenda ou quando body == nome do arquivo
                      ((message.mediaType === "image" || message.mediaType === "video") && (
                        renderableBodyTrim === "" ||
                        (safeTrim(getFileNameFromUrl(message.mediaUrl) || "")) === renderableBodyTrim
                      ))
                    )
                  }
                )}>
                  {message.quotedMsg && renderQuotedMessage(message)}
                  {(() => {
                    const bodyTrim = renderableBodyTrim;

                    // Stickers/GIFs: nunca exibir texto
                    if (message.mediaType === "sticker" || message.mediaType === "gif") return null;

                    // Remover texto de áudios COM player inline, arquivos, e mensagens especiais
                    // Para áudio sem mediaUrl (history sync), NÃO filtrar - deixar cair no placeholder abaixo
                    if (
                      (["audio", "ptt", "audioMessage"].includes(message.mediaType) && message.mediaUrl) ||
                      message.mediaType === "application" ||
                      message.mediaType === "document" ||
                      message.mediaType === "reactionMessage" ||
                      message.mediaType === "locationMessage" ||
                      message.mediaType === "contactMessage"
                    ) {
                      return null;
                    }

                    // Para imagens e vídeos: placeholder quando mídia não disponível
                    if (message.mediaType === "image" || message.mediaType === "video") {
                      if (!message.mediaUrl) {
                        // Mídia do history sync sem arquivo baixado
                        if (!bodyTrim) {
                          const icon = message.mediaType === "image" ? "📷" : "🎥";
                          const label = message.mediaType === "image" ? "Imagem" : "Vídeo";
                          return <span style={{ color: '#999', fontStyle: 'italic', fontSize: 13 }}>{icon} {label} não disponível</span>;
                        }
                        // Se tem caption (body), exibir normalmente abaixo
                      } else {
                        const fileName = getFileNameFromUrl(message.mediaUrl) || "";
                        // Se body é vazio OU é igual ao nome do arquivo, não exibir
                        if (!bodyTrim || bodyTrim === safeTrim(fileName)) {
                          return null;
                        }
                      }
                    }

                    // Áudio sem mediaUrl (history sync)
                    if (["audio", "ptt", "audioMessage"].includes(message.mediaType)) {
                      if (!message.mediaUrl && !bodyTrim) {
                        return <span style={{ color: '#999', fontStyle: 'italic', fontSize: 13 }}>🎵 Áudio não disponível</span>;
                      }
                    }

                    if (!renderableBody) {
                      return null;
                    }

                    // Demais tipos (texto)
                    return xmlRegex.test(renderableBody)
                      ? <span>{formatXml(cleanButtonMarkers(renderableBody, message))}</span>
                      : <MarkdownWrapper>{(lgpdDeleteMessage && message.isDeleted) ? "🚫 _Mensagem apagada_ " : cleanButtonMarkers(renderableBody, message)}</MarkdownWrapper>;
                  })()}

                  {/* Renderiza botões interativos se houver dataJson com botões */}
                  <ButtonsPreview message={message} />

                  {["audio", "ptt", "audioMessage"].includes(message.mediaType) && (
                    <span className={classes.audioDuration}>
                      <AudioDurationTag src={message.mediaUrl} />
                    </span>
                  )}

                  <span className={classes.timestamp}>
                    {message.isEdited ? "Editada " + format(parseISO(message.createdAt), "HH:mm") : format(parseISO(message.createdAt), "HH:mm")}
                    {!isLeft && renderMessageAck(message)}
                  </span>
                </div>
              </div>
            </div>
          </div>
        </React.Fragment >
      );
    });
    return view;
  };

  return (
    <div className={classes.messagesListWrapper} onDragEnter={readOnly ? undefined : handleDrag}>
      {!readOnly && dragActive && <div className={classes.dragElement} onDragEnter={handleDrag} onDragLeave={handleDrag} onDragOver={handleDrag} onDrop={handleDrop}>Solte o arquivo aqui</div>}

      {!readOnly && (
        <MessageOptionsMenu
          message={selectedMessage}
          anchorEl={anchorEl}
          menuOpen={messageOptionsMenuOpen}
          handleClose={handleCloseMessageOptionsMenu}
          isGroup={isGroup}
          whatsappId={whatsappId}
          queueId={queueId}
        />
      )}
      <div
        id={containerId}
        ref={messagesListRef}
        className={classes.messagesList}
        onScroll={handleScroll}
      >
        {uiReady && (messagesList.length > 0 ?
          renderMessages()
          : [])}
      </div>
      {!uiReady && (
        <div className={classes.messagesList} style={{ position: 'absolute', inset: 0, padding: 20, pointerEvents: 'none' }}>
          <div className={classes.skelBubbleLeft}>
            <div className={classes.skelLine} style={{ width: 220 }} />
            <div className={classes.skelLine} style={{ width: 180 }} />
            <div className={classes.skelLine} style={{ width: 140 }} />
          </div>
          <div className={classes.skelBubbleRight}>
            <div className={classes.skelLine} style={{ width: 200 }} />
            <div className={classes.skelLine} style={{ width: 160 }} />
          </div>
          <div className={classes.skelBubbleLeft}>
            <div className={classes.skelLine} style={{ width: 260 }} />
          </div>
        </div>
      )}

      {(channel !== "whatsapp" && channel !== undefined) && (
        <div
          style={{
            width: "100%",
            display: "flex",
            padding: "10px",
            alignItems: "center",
            backgroundColor: "#E1F3FB",
          }}
        >
          {channel === "facebook" ? (
            <Facebook />
          ) : (
            <Instagram />
          )}

          <span>
            Você tem 24h para responder após receber uma mensagem, de acordo
            com as políticas do Facebook.
          </span>
        </div>
      )}
      {/* Aviso de janela 24h fechada para API Oficial */}
      {channel === "whatsapp" && isOfficialChannel && isWindowClosed && (
        <div
          style={{
            width: "100%",
            display: "flex",
            padding: "10px 16px",
            alignItems: "center",
            backgroundColor: isTemplateSentRecently ? "#E3F2FD" : "#FFF3E0",
            borderTop: isTemplateSentRecently ? "1px solid #2196F3" : "1px solid #FFB74D",
            gap: 12,
          }}
        >
          <div
            style={{
              backgroundColor: isTemplateSentRecently ? "#2196F3" : "#FF9800",
              borderRadius: "50%",
              width: 32,
              height: 32,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
            }}
          >
            <span style={{ color: "#fff", fontSize: 16 }}>
              {isTemplateSentRecently ? "⏳" : "⚠️"}
            </span>
          </div>
          <div style={{ display: "flex", flexDirection: "column", flex: 1 }}>
            <span style={{ fontWeight: 600, color: isTemplateSentRecently ? "#1565C0" : "#E65100", fontSize: 14 }}>
              {isTemplateSentRecently ? "Template enviado nas últimas 24h" : "Janela de 24h fechada"}
            </span>
            <span style={{ color: isTemplateSentRecently ? "#0D47A1" : "#BF360C", fontSize: 12 }}>
              {isTemplateSentRecently 
                ? "Você já enviou um template recentemente. Aguarde a resposta do contato para continuar a conversa sem custos adicionais."
                : "Para enviar mensagens, use o botão de template ao lado do campo de texto."}
            </span>
          </div>
        </div>
      )}
      {loading && (
        <div>
          <CircularProgress className={classes.circleLoading} />
        </div>
      )}

      <Dialog open={videoDialog.open} onClose={() => setVideoDialog({ open: false, url: null })} maxWidth="md">
        <DialogContent style={{ padding: 0 }}>
          {videoDialog.url && (
            <SafeMediaPreview 
              src={videoDialog.url} 
              type="video"
              controls 
              style={{ maxWidth: '90vw', maxHeight: '85vh', display: 'block' }} 
            />
          )}
        </DialogContent>
      </Dialog>

      <Dialog open={pdfDialog.open} onClose={() => setPdfDialog({ open: false, url: null })} maxWidth="lg" fullWidth>
        <DialogContent style={{ padding: 0 }}>
          {pdfDialog.url && (
            <iframe title="PDF" src={pdfDialog.url} style={{ width: '100%', height: '85vh', border: 'none' }} />
          )}
        </DialogContent>
      </Dialog>

      {/* Modal de mídia estilo WhatsApp */}
      <MediaModal
        open={mediaModal.open}
        onClose={handleCloseMediaModal}
        mediaUrl={mediaModal.mediaUrl}
        mediaType={mediaModal.mediaType}
        message={mediaModal.message}
        allMedia={getAllMediaFromConversation()}
        contactName={mediaModal.message?.contact?.name || mediaModal.message?.ticket?.contact?.name || ""}
        contactAvatar={
          mediaModal.message?.contact?.urlPicture ||
          mediaModal.message?.contact?.profilePicUrl ||
          mediaModal.message?.ticket?.contact?.urlPicture ||
          mediaModal.message?.ticket?.contact?.profilePicUrl ||
          ""
        }
        mediaDate={mediaModal.message?.createdAt ? new Date(mediaModal.message.createdAt).toLocaleString('pt-BR') : ""}
      />
    </div>
  );
};

export default React.memo(MessagesList);
