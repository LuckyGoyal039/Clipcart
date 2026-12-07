"use client";
import { Studio } from "@/components/studio";
import type { Character } from "@/lib/api-types";

export function CharacterStudio({ character }: { character: Character }) {
  return <Studio character={character} />;
}
