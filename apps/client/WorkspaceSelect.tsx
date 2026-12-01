import { Label, ListBox, Select } from '@heroui/react'
import { ChevronDown } from 'lucide-react'
import type { ReactNode } from 'react'

type WorkspaceSelectProps = {
  label: string
  value: string
  options: readonly { value: string; label: string }[]
  onChange: (value: string) => void
  disabled?: boolean
  placeholder?: string
  field?: boolean
  startIcon?: ReactNode
  className?: string
}

export function WorkspaceSelect({ label, value, options, onChange, disabled, placeholder, field, startIcon, className }: WorkspaceSelectProps) {
  return <Select
    aria-label={field ? undefined : label}
    className={['workspace-select', field && 'workspace-select--field', className].filter(Boolean).join(' ')}
    isDisabled={disabled}
    placeholder={placeholder}
    value={value || null}
    onChange={key => { if (typeof key === 'string') onChange(key) }}
  >
    {field && <Label>{label}</Label>}
    <Select.Trigger className="workspace-select-trigger">
      {startIcon}
      <Select.Value />
      <Select.Indicator><ChevronDown aria-hidden="true" /></Select.Indicator>
    </Select.Trigger>
    <Select.Popover className="workspace-select-popup" placement="bottom start" offset={6}>
      <ListBox>
        {options.map(option => <ListBox.Item key={option.value} id={option.value} textValue={option.label}>
          <span>{option.label}</span><ListBox.ItemIndicator />
        </ListBox.Item>)}
      </ListBox>
    </Select.Popover>
  </Select>
}
