"use client";
import { Sparkles } from "lucide-react";
import { LinkButton } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/misc";
import type { Character } from "@/lib/api-types";

/** Placeholder until the composer lands: links to Create with this character selected. */
export function CharacterStudio({ character }: { character: Character }) {
  return (
    <EmptyState
      icon={<Sparkles className="h-6 w-6" />}
      title={`Generate ${character.name}`}
      body="Describe a scene and get an image with this face."
      action={<LinkButton href={`/create?character=${character.id}`}>Open the composer</LinkButton>}
    />
  );
}
