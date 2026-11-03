import React from "react";
import { Cell, Pie, PieChart, ResponsiveContainer } from "recharts";
import BentoCard from "../../../components/bento/BentoCard";
import useCountUp from "../../../components/bento/useCountUp";
import { getChannelMeta, ChannelLogo } from "./channelMeta";
import { i18n } from "../../../translate/i18n";

// Donut "Conversas por canal": distribuição dos tickets do período
// com total no centro e legenda com logo real de cada canal.
const ChannelsCard = ({ className = "", channels = [], loading }) => {
  const total = channels.reduce((acc, c) => acc + Number(c.count || 0), 0);
  const counted = useCountUp(total);

  const items = channels
    .filter((c) => Number(c.count) > 0)
    .map((c) => ({ ...c, meta: getChannelMeta(c.channel) }));

  const hasData = total > 0;
  const chartData = hasData ? items : [{ meta: { color: "#e2e8f0" }, count: 1 }];

  return (
    <BentoCard className={className} hover={false}>
      <div className="bento-card-header">
        <h3 className="bento-card-title">
          {i18n.t("dashboard.channels.title") || "Conversas por canal"}
        </h3>
      </div>

      <div className="bento-channels">
        <div className="bento-channels-donut">
          <ResponsiveContainer width="100%" height="100%">
            <PieChart>
              <Pie
                data={chartData}
                dataKey="count"
                nameKey="channel"
                cx="50%"
                cy="50%"
                innerRadius={56}
                outerRadius={80}
                strokeWidth={0}
                isAnimationActive={false}
              >
                {chartData.map((entry, index) => (
                  <Cell key={`ch-${index}`} fill={entry.meta.color} />
                ))}
              </Pie>
            </PieChart>
          </ResponsiveContainer>
          <div className="bento-channels-center">
            <strong>{loading ? "—" : counted.toLocaleString("pt-BR")}</strong>
            <span>{i18n.t("dashboard.channels.conversations") || "conversas"}</span>
          </div>
        </div>

        <div className="bento-channels-legend">
          {!hasData && !loading && (
            <span className="bento-muted">
              {i18n.t("mainDrawer.appBar.notRegister") || "Sem dados no período"}
            </span>
          )}
          {items.map((c) => (
            <div className="bento-channel-row" key={c.channel}>
              <ChannelLogo channel={c.channel} />
              <span className="bento-channel-name">{c.meta.name}</span>
              <span className="bento-channel-value">
                {Math.round((Number(c.count) / total) * 100)}%
              </span>
            </div>
          ))}
        </div>
      </div>
    </BentoCard>
  );
};

export default ChannelsCard;
