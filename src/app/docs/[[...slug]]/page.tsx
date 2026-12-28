import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import {
  DocsBody,
  DocsDescription,
  DocsPage,
  DocsTitle,
} from "fumadocs-ui/layouts/docs/page";
import defaultMdxComponents, { createRelativeLink } from "fumadocs-ui/mdx";
import { docsSource } from "@/modules/docs/source";

const FIRST_PAGE = "/docs/getting-started";

interface DocumentationPageProps {
  params: Promise<{ slug?: string[] }>;
}

export const generateStaticParams = () => [
  { slug: [] },
  ...docsSource.generateParams(),
];

export const generateMetadata = async ({
  params,
}: DocumentationPageProps): Promise<Metadata> => {
  const page = docsSource.getPage((await params).slug);
  if (!page) return {};

  const { title, description } = page.data;
  return {
    title,
    description,
    alternates: { canonical: page.url },
    openGraph: { type: "article", title, description, url: page.url },
    twitter: { card: "summary", title, description },
  };
};

const DocumentationPage = async ({ params }: DocumentationPageProps) => {
  const { slug } = await params;
  const page = docsSource.getPage(slug);
  if (!page) {
    if (!slug?.length) redirect(FIRST_PAGE);
    notFound();
  }

  const { body: Content, description, title, toc } = page.data;
  return (
    <DocsPage toc={toc}>
      <DocsTitle>{title}</DocsTitle>
      <DocsDescription>{description}</DocsDescription>
      <DocsBody>
        <Content
          components={{
            ...defaultMdxComponents,
            a: createRelativeLink(docsSource, page),
          }}
        />
      </DocsBody>
    </DocsPage>
  );
};

export default DocumentationPage;
