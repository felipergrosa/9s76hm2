import React from "react";
import { Globe, MessageSquare, Send } from "lucide-react";
import whatsappIcon from "../../../assets/whatsapp.png";
import instagramIcon from "../../../assets/instagram.png";
import facebookIcon from "../../../assets/facebook.png";

// Metadados visuais por canal: nome exibido, cor do donut/legend
// e logo (asset) ou ícone lucide de fallback.
const CHANNEL_META = {
  whatsapp: { name: "WhatsApp", color: "#25D366", img: whatsappIcon },
  whatsappapi: { name: "WhatsApp API", color: "#128C7E", img: whatsappIcon },
  instagram: { name: "Instagram", color: "#E1306C", img: instagramIcon },
  facebook: { name: "Facebook", color: "#1877F2", img: facebookIcon },
  messenger: { name: "Messenger", color: "#1877F2", img: facebookIcon },
  telegram: { name: "Telegram", color: "#229ED9", icon: <Send size={14} /> },
  sms: { name: "SMS", color: "#f39c12", icon: <MessageSquare size={14} /> },
  webchat: { name: "Webchat", color: "#8e44ad", icon: <Globe size={14} /> },
  site: { name: "Site", color: "#8e44ad", icon: <Globe size={14} /> },
};

export const getChannelMeta = (channel) => {
  const key = String(channel || "").toLowerCase();
  return (
    CHANNEL_META[key] || {
      name: channel || "Outros",
      color: "#94a3b8",
      icon: <MessageSquare size={14} />,
    }
  );
};

// Logo do canal: <img> quando houver asset, senão ícone lucide.
export const ChannelLogo = ({ channel, size = 26 }) => {
  const meta = getChannelMeta(channel);
  return (
    <span
      className="bento-channel-logo"
      style={{ background: meta.img ? "transparent" : meta.color, width: size, height: size }}
    >
      {meta.img ? <img src={meta.img} alt={meta.name} /> : meta.icon}
    </span>
  );
};

export default CHANNEL_META;
