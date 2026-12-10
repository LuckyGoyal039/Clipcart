"use client";
import { RadioGroup } from "@/components/ds/radio-group/radio-group";
import { VOICE_OPTIONS } from "@/lib/ui-config/talking-options";
import type { VoiceId } from "@/lib/voices";

export type VoicePickerProps = {
  value: VoiceId;
  onValueChange: (v: VoiceId) => void;
  disabled?: boolean;
  className?: string;
};

/**
 * The voice for a talking video: native radios (arrow keys, one Tab stop) with a label and a language line.
 * No preview yet: samples come with the Kokoro voice, so V4 ships the labels only.
 */
export function VoicePicker({ value, onValueChange, disabled, className }: VoicePickerProps) {
  return (
    <RadioGroup
      legend="Voice"
      options={VOICE_OPTIONS}
      value={value}
      onValueChange={onValueChange}
      columns={2}
      disabled={disabled}
      className={className}
      testId="talk-voice"
    />
  );
}
