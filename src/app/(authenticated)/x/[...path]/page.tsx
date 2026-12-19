import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { PageContainer } from "@/components/ui/page-container";
import { ExtensionScreenOutlet } from "@/extensions/client";
import { resolveExtensionScreen } from "@/extensions/server";

// Add-on screens for signed-in members. The (authenticated) layout has
// already checked the session. Without an add-on, or for a path no add-on
// screen declares, the page is not found.
export const dynamic = "force-dynamic";

type Props = PageProps<"/x/[...path]">;

const readSegments = async (params: Props["params"]): Promise<string[]> => {
  const { path } = (await params) as { path?: string[] };
  return (path ?? []).filter(Boolean);
};

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const match = resolveExtensionScreen(await readSegments(params));
  return { title: match?.screen.title ?? "Not found" };
}

const ExtensionScreenPage = async ({ params }: Props) => {
  const segments = await readSegments(params);
  const match = resolveExtensionScreen(segments);
  if (!match) notFound();
  return (
    <PageContainer>
      <ExtensionScreenOutlet
        screenId={match.screen.id}
        path={segments}
        params={match.params}
      />
    </PageContainer>
  );
};

export default ExtensionScreenPage;
