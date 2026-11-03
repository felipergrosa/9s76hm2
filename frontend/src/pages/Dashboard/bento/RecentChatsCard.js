import React from "react";
import moment from "moment";
import BentoCard from "../../../components/bento/BentoCard";
import { getChannelMeta } from "./channelMeta";
import { i18n } from "../../../translate/i18n";

// Avatar do contato: foto quando existir, senão iniciais coloridas.
const AVATAR_COLORS = ["#3598dc", "#32c5d2", "#26c281", "#8e44ad", "#e7505a", "#f39c12"];

const ContactAvatar = ({ contact }) => {
  const name = contact?.name || contact?.number || "?";
  const initial = name.trim().charAt(0).toUpperCase();
  const color = AVATAR_COLORS[(contact?.id || initial.charCodeAt(0)) % AVATAR_COLORS.length];

  if (contact?.profilePicUrl) {
    return <img src={contact.profilePicUrl} alt={name} />;
  }
  return (
    <span className="bento-avatar-dot" style={{ background: color }}>
      {initial}
    </span>
  );
};

// Horário relativo: hoje → HH:mm, ontem → "Ontem", demais → DD/MM.
const formatTime = (date) => {
  if (!date) return "";
  const m = moment(date);
  if (m.isSame(moment(), "day")) return m.format("HH:mm");
  if (m.isSame(moment().subtract(1, "day"), "day")) {
    return i18n.t("dashboard.recent.yesterday") || "Ontem";
  }
  return m.format("DD/MM");
};

// Badge circular do canal sobreposto ao avatar (logo ou ícone lucide).
const ChannelBadge = ({ channel }) => {
  const meta = getChannelMeta(channel);
  return (
    <span
      className="bento-recent-channel"
      style={{ background: meta.img ? "var(--card, #fff)" : meta.color }}
    >
      {meta.img ? <img src={meta.img} alt={meta.name} /> : meta.icon}
    </span>
  );
};

// "Histórico recente": últimos tickets com foto/iniciais do contato,
// badge do canal, preview da última mensagem e horário.
const RecentChatsCard = ({ className = "", tickets = [], loading }) => {
  return (
    <BentoCard className={className} hover={false}>
      <div className="bento-card-header">
        <h3 className="bento-card-title">
          {i18n.t("dashboard.recent.title") || "Histórico recente"}
        </h3>
      </div>

      <div className="bento-recent-list">
        {loading && tickets.length === 0 && (
          <span className="bento-shimmer" style={{ minWidth: "60%" }} />
        )}
        {!loading && tickets.length === 0 && (
          <span className="bento-muted">
            {i18n.t("mainDrawer.appBar.notRegister") || "Nenhum registro"}
          </span>
        )}
        {tickets.map((t) => (
          <div className="bento-recent-row" key={t.id}>
            <div className="bento-recent-avatar">
              <ContactAvatar contact={t.contact} />
              <ChannelBadge channel={t.channel} />
            </div>
            <div className="bento-recent-text">
              <span className="bento-recent-name">
                {t.contact?.name || t.contact?.number || "—"}
              </span>
              <span className="bento-recent-msg">
                {t.lastMessage || "—"}
              </span>
            </div>
            <span className="bento-recent-time">{formatTime(t.updatedAt)}</span>
          </div>
        ))}
      </div>
    </BentoCard>
  );
};

export default RecentChatsCard;
