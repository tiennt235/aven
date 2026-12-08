import { Search, X } from "lucide-react";
import { forwardRef, type InputHTMLAttributes, type KeyboardEvent } from "react";
import { Icon, ICON } from "../icons.js";
import "./primitives.css";

export interface SearchInputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "type"> {
  value: string;
  onChange: (value: string) => void;
  /** Accessible name. */
  label: string;
  /** Escape clears the text first (default); off where Escape must close at once (the palette). */
  clearOnEscape?: boolean;
}

/** A search field: leading search icon, a clear button once it has text, Escape clears it (and only then passes on). */
export const SearchInput = forwardRef<HTMLInputElement, SearchInputProps>(function SearchInput(
  { value, onChange, label, className = "", onKeyDown, clearOnEscape = true, ...rest },
  ref,
) {
  const key = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape" && value && clearOnEscape) {
      e.preventDefault();
      e.stopPropagation();
      onChange("");
    }
    onKeyDown?.(e);
  };
  return (
    <div className={`search-input ${className}`.trim()}>
      <Icon icon={Search} size={ICON.sm} />
      <input
        ref={ref}
        type="search"
        className="input"
        aria-label={label}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={key}
        {...rest}
      />
      {value ? (
        <button type="button" className="search-clear" aria-label={`Clear ${label.toLowerCase()}`} onClick={() => onChange("")}>
          <Icon icon={X} size={ICON.sm} />
        </button>
      ) : null}
    </div>
  );
});
