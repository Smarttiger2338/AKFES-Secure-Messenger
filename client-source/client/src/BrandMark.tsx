import "./brand.css";

/** The brand is a symbol; shields remain reserved for security status/actions. */
export function BrandMark({ className = "", tile = false }: { className?: string; tile?: boolean }) {
  return <span className={`akfes-brand-mark${tile ? " akfes-brand-tile" : ""}${className ? ` ${className}` : ""}`} aria-hidden="true">
    <img className="akfes-brand-glyph" src="/brand/akfes-symbol.svg" alt="" draggable={false}/>
  </span>;
}
