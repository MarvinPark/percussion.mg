"use client";

import { useEffect, useMemo, useRef, useState } from "react";

const MAX_RESULTS = 40;

type ProductFieldSuggestInputProps = {
  id?: string;
  value: string;
  options: string[];
  onChange: (value: string) => void;
  placeholder?: string;
  required?: boolean;
  className?: string;
  ariaLabel: string;
};

export default function ProductFieldSuggestInput({
  id,
  value,
  options,
  onChange,
  placeholder,
  required = false,
  className = "",
  ariaLabel,
}: ProductFieldSuggestInputProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [highlightIndex, setHighlightIndex] = useState(0);
  const isComposingRef = useRef(false);

  const matches = useMemo(() => {
    const query = value.trim().toLowerCase();
    if (!query) return [];
    return options
      .filter((option) => option.toLowerCase().includes(query))
      .slice(0, MAX_RESULTS);
  }, [options, value]);

  useEffect(() => {
    setHighlightIndex(0);
  }, [matches]);

  useEffect(() => {
    function handlePointerDown(event: MouseEvent) {
      if (
        containerRef.current &&
        !containerRef.current.contains(event.target as Node)
      ) {
        setOpen(false);
      }
    }

    document.addEventListener("mousedown", handlePointerDown);
    return () => document.removeEventListener("mousedown", handlePointerDown);
  }, []);

  function selectOption(option: string) {
    onChange(option);
    setOpen(false);
  }

  const showList = open && matches.length > 0;

  return (
    <div
      ref={containerRef}
      className={`relative min-w-0 ${showList ? "z-20" : ""}`}
    >
      <input
        id={id}
        required={required}
        value={value}
        placeholder={placeholder}
        autoComplete="off"
        aria-label={ariaLabel}
        role="combobox"
        aria-expanded={showList}
        aria-autocomplete="list"
        onCompositionStart={() => {
          isComposingRef.current = true;
        }}
        onCompositionEnd={(event) => {
          isComposingRef.current = false;
          const nextValue = event.currentTarget.value;
          onChange(nextValue);
          setOpen(nextValue.trim().length > 0);
        }}
        onChange={(event) => {
          const nextValue = event.target.value;
          onChange(nextValue);
          setOpen(nextValue.trim().length > 0);
        }}
        onFocus={() => {
          if (value.trim()) setOpen(true);
        }}
        onBlur={() => {
          setOpen(false);
        }}
        onKeyDown={(event) => {
          if (isComposingRef.current || event.nativeEvent.isComposing) return;

          if (event.key === "ArrowDown") {
            if (matches.length === 0) return;
            event.preventDefault();
            if (!open) {
              setOpen(true);
              setHighlightIndex(0);
              return;
            }
            setHighlightIndex((current) => (current + 1) % matches.length);
            return;
          }

          if (event.key === "ArrowUp") {
            if (matches.length === 0) return;
            event.preventDefault();
            if (!open) {
              setOpen(true);
              setHighlightIndex(0);
              return;
            }
            setHighlightIndex(
              (current) => (current - 1 + matches.length) % matches.length,
            );
            return;
          }

          if (event.key === "Enter" && showList) {
            event.preventDefault();
            selectOption(matches[highlightIndex] ?? matches[0]);
            return;
          }

          if (event.key === "Escape") {
            setOpen(false);
          }
        }}
        className={className}
      />

      {showList ? (
        <ul className="absolute z-40 mt-1 max-h-48 w-full min-w-[8rem] overflow-auto rounded-md border border-zinc-300 bg-white py-1 shadow-lg dark:border-zinc-600 dark:bg-zinc-900">
          {matches.map((option, index) => (
            <li key={option}>
              <button
                type="button"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => selectOption(option)}
                className={`block w-full truncate px-2 py-1 text-left text-[11px] ${
                  index === highlightIndex
                    ? "bg-blue-50 text-blue-900 dark:bg-blue-950 dark:text-blue-100"
                    : "text-zinc-800 hover:bg-zinc-50 dark:text-zinc-200 dark:hover:bg-zinc-800"
                }`}
              >
                {option}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
