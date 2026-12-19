export default function LoadingState({ label = "正在加载…", rows = 3, cards = false }) {
  return (
    <div className="loading-state" role="status" aria-busy="true" aria-label={label}>
      <span className="loading-state-label">{label}</span>
      {Array.from({ length: rows }).map((_, index) => (
        <div
          className={`skeleton ${cards ? "skeleton-card" : "skeleton-line"}`}
          key={index}
          aria-hidden="true"
        />
      ))}
    </div>
  );
}
