import { redirect } from "next/navigation";

export default async function DocsSlugRedirect({
  params,
}: {
  params: Promise<{ slug: string[] }>;
}) {
  const { slug } = await params;
  const path = slug.map(encodeURIComponent).join("/");
  redirect(`https://frost.build/docs/${path}`);
}
