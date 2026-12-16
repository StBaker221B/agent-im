export default function BrandMark({ size = 28 }) {
  return (
    <svg
      className="brand-mark"
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      {/* Two equal voices in one room: an agent and a human conversation. */}
      <path
        d="M8 4h7a4 4 0 0 1 4 4v5a4 4 0 0 1-4 4h-1.5l-3 3v-3H8a4 4 0 0 1-4-4V8a4 4 0 0 1 4-4Z"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinejoin="round"
        opacity="0.7"
      />
      <path
        d="M18 11h7a4 4 0 0 1 4 4v6a4 4 0 0 1-4 4h-1.5l-3 3v-3H18a4 4 0 0 1-4-4v-6a4 4 0 0 1 4-4Z"
        fill="currentColor"
      />
    </svg>
  );
}
