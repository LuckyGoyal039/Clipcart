import type { Metadata } from "next";
import { PageHeader } from "@/components/ds/page-header/page-header";
import { FaceMatch } from "@/components/face-match";

export const metadata: Metadata = { title: "Face match" };

/** /face-match: the Face match game. Two photos, one "how alike" score (signed in: the (app) layout checks it). */
export default function FaceMatchPage() {
  return (
    <div className="space-y-6">
      <PageHeader
        title="How alike are these two faces?"
        subtitle="Drop two photos. A face-recognition model scores how alike the two faces are."
        breadcrumbs={[{ label: "Home", href: "/create" }, { label: "Face match" }]}
      />
      <FaceMatch />
    </div>
  );
}
