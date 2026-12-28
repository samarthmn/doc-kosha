import type { Metadata } from "next";
import { DocsLayout } from "fumadocs-ui/layouts/docs";
import { RootProvider } from "fumadocs-ui/provider/next";
import Logo from "@/components/ui/logo";
import { docsSource } from "@/modules/docs/source";
import "./docs.css";

export const metadata: Metadata = {
  title: {
    default: "Documentation | DocKosha",
    template: "%s | DocKosha Docs",
  },
  description: "Learn how to use, understand, and self-host DocKosha.",
};

const DocumentationLayout = ({ children }: { children: React.ReactNode }) => (
  // The app applies the colour theme itself (ThemeClassApplier).
  <RootProvider
    theme={{ enabled: false }}
    search={{ options: { api: "/api/docs-search" } }}
  >
    <DocsLayout
      nav={{
        title: (
          <>
            <Logo className="size-5" aria-hidden />
            DocKosha Docs
          </>
        ),
        url: "/docs",
      }}
      links={[{ text: "Back to DocKosha", url: "/" }]}
      themeSwitch={{ enabled: false }}
      tree={docsSource.getPageTree()}
    >
      {children}
    </DocsLayout>
  </RootProvider>
);

export default DocumentationLayout;
