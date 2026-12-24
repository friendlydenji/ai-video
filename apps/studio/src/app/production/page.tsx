import ProductionWorkspace from "./workspace";

export default async function ProductionPage({ searchParams }: { searchParams: Promise<{ channel?: string }> }) {
  const { channel } = await searchParams;
  const initialChannel = typeof channel === "string" ? channel : undefined;
  return <ProductionWorkspace key={initialChannel} initialChannel={initialChannel} />;
}
