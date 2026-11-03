import React from "react";
import { TrendingDown, TrendingUp } from "lucide-react";
import BentoCard from "./BentoCard";
import useCountUp from "./useCountUp";

// KPI compacto do bento: label + valor com count-up + ícone colorido.
// `delta` (%) opcional: badge de tendência vs. período anterior.
// `invertDelta`: para métricas onde queda é bom (ex.: tempo médio).
const StatCard = ({ className = "", label, value, icon, accent, loading, delta, invertDelta = false }) => {
  const isNumeric = typeof value === "number";
  const counted = useCountUp(isNumeric ? value : 0);

  const hasDelta = typeof delta === "number" && Number.isFinite(delta);
  const up = delta > 0;
  // bom = subiu em métrica normal, ou caiu em métrica invertida
  const good = hasDelta && delta !== 0 && up !== invertDelta;

  return (
    <BentoCard className={className}>
      <div className="bento-stat">
        <div>
          <span className="bento-label">{label}</span>
          <div className="bento-value" style={{ marginTop: 6 }}>
            {loading ? (
              <span className="bento-shimmer" />
            ) : isNumeric ? (
              counted
            ) : (
              value
            )}
          </div>
          {hasDelta && !loading && delta !== 0 && (
            <span className={`bento-trend ${good ? "is-up" : "is-down"}`}>
              {up ? <TrendingUp size={13} /> : <TrendingDown size={13} />}
              {Math.abs(Math.round(delta))}%
              <span className="bento-trend-label">vs. período anterior</span>
            </span>
          )}
        </div>
        <div className="bento-icon" style={{ background: accent }}>
          {icon}
        </div>
      </div>
    </BentoCard>
  );
};

export default StatCard;
