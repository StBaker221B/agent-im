import Icon from "./Icon";

export default function EmptyState({
  icon = "alert",
  title,
  description,
  actionLabel,
  onAction,
  secondaryLabel,
  onSecondary,
  className = "",
}) {
  return (
    <div className={`empty-state${className ? ` ${className}` : ""}`} role="status">
      <span className="empty-state-icon" aria-hidden="true">
        <Icon name={icon} size={22} />
      </span>
      <strong className="empty-state-title">{title}</strong>
      {description ? <p className="empty-state-desc">{description}</p> : null}
      {actionLabel || secondaryLabel ? (
        <div className="empty-state-actions">
          {actionLabel ? (
            <button type="button" className="primary small" onClick={onAction}>
              {actionLabel}
            </button>
          ) : null}
          {secondaryLabel ? (
            <button type="button" className="ghost small" onClick={onSecondary}>
              {secondaryLabel}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
