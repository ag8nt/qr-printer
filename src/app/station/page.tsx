import type { Metadata } from "next";
import StationPanel from "@/components/station-panel";

export const metadata: Metadata = {
  title: "KioskPrint Station — Printer & Queue Access Panel",
};

export default function StationPage() {
  return <StationPanel />;
}
