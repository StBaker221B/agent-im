import { useEffect, useState } from "react";
import { colorFor, initial } from "../format";

export default function Avatar({ name, size = 38, square = false, group = false, src = null, alt = "" }) {
  const color = colorFor(name);
  const [failedSrc, setFailedSrc] = useState(null);
  const label = alt || name || (group ? "群聊" : "头像");

  useEffect(() => {
    setFailedSrc(null);
  }, [src]);

  const showImage = Boolean(src) && failedSrc !== src;
  const style = {
    "--avatar-color": color,
    width: size,
    height: size,
    fontSize: Math.round(size * 0.42),
  };

  if (showImage) {
    return (
      <span className={`avatar has-image${square ? " square" : ""}`} style={style}>
        <img
          src={src}
          alt={label}
          width={size}
          height={size}
          draggable={false}
          decoding="async"
          onError={() => setFailedSrc(src)}
        />
      </span>
    );
  }

  return (
    <span className={`avatar${square ? " square" : ""}`} style={style} role="img" aria-label={label}>
      {group ? "群" : initial(name)}
    </span>
  );
}
