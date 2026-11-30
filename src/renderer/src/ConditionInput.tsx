import { useCallback, useId, useMemo, useState } from 'react'
import type { ChangeEvent, KeyboardEvent } from 'react'
import { matchConditionHistory, type ConditionHistoryEntry } from '../../shared/conditionHistory'

interface ConditionInputProps {
  value: string
  onChange: (value: string) => void
  history: readonly ConditionHistoryEntry[]
  label: string
  placeholder: string
  noMatchText: string
}

/**
 * 品相 input with a recently-used dropdown. Clicking/focusing shows the 10
 * most recent values; typing filters by case-insensitive substring. History is
 * never edited here — a value is only recorded when 入库 is confirmed.
 */
export function ConditionInput({ value, onChange, history, label, placeholder, noMatchText }: ConditionInputProps) {
  const inputId = useId()
  const listId = useId()
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(-1)

  const suggestions = useMemo(() => matchConditionHistory(history, value), [history, value])
  const showList = open && history.length > 0

  const select = useCallback((next: string) => {
    onChange(next)
    setOpen(false)
    setActiveIndex(-1)
  }, [onChange])

  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      // The dialog listens for Escape on window; keep it open when only the
      // dropdown is being dismissed.
      if (open) event.stopPropagation()
      setOpen(false)
      setActiveIndex(-1)
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (suggestions.length === 0) return
      event.preventDefault()
      if (!open) {
        setOpen(true)
        setActiveIndex(0)
        return
      }
      setActiveIndex(prev => event.key === 'ArrowDown'
        ? (prev + 1) % suggestions.length
        : (prev <= 0 ? suggestions.length - 1 : prev - 1))
      return
    }
    if (event.key === 'Enter' && open && activeIndex >= 0 && suggestions[activeIndex]) {
      event.preventDefault()
      select(suggestions[activeIndex])
    }
  }, [activeIndex, open, select, suggestions])

  return (
    <div className="archive-field archive-condition-field">
      <span>{label}</span>
      <input
        id={inputId}
        type="text"
        value={value}
        placeholder={placeholder}
        autoComplete="off"
        role="combobox"
        aria-expanded={showList}
        aria-controls={listId}
        onChange={(event: ChangeEvent<HTMLInputElement>) => {
          onChange(event.target.value)
          setOpen(true)
          setActiveIndex(-1)
        }}
        onFocus={() => { setOpen(true); setActiveIndex(-1) }}
        onBlur={() => { setOpen(false); setActiveIndex(-1) }}
        onKeyDown={handleKeyDown}
      />
      {showList && (
        <ul className="condition-suggestions" id={listId} role="listbox">
          {suggestions.length === 0 ? (
            <li className="condition-suggestions-empty">{noMatchText}</li>
          ) : suggestions.map((item, index) => (
            <li
              key={item}
              role="option"
              aria-selected={index === activeIndex}
              className={`condition-suggestion ${index === activeIndex ? 'active' : ''}`}
              // Keep focus on the input so blur does not close the list first.
              onMouseDown={event => event.preventDefault()}
              onClick={() => select(item)}
            >
              {item}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
