/**
 * Deterministic sample business data, shared by the SQLite and Postgres seeders so the same
 * questions give the same answers on either backend. Planted: Q2-2024 closed_won = 8 deals, $178,000.
 */

export interface Account { id: number; name: string; tier: string; industry: string; }
export interface Rep { id: number; name: string; team: string; }
export interface Deal {
  name: string;
  account_id: number;
  rep_id: number;
  amount: number;
  stage: string;
  created_date: string;
  close_date: string | null;
}

export function sampleData(): { accounts: Account[]; reps: Rep[]; deals: Deal[] } {
  const accounts: Account[] = [
    { id: 1, name: "Helix Logistics", tier: "Enterprise", industry: "Logistics" },
    { id: 2, name: "Meridian Biotech", tier: "Mid-Market", industry: "Healthcare" },
    { id: 3, name: "Northwind Robotics", tier: "Enterprise", industry: "Manufacturing" },
    { id: 4, name: "Cobalt Payments", tier: "Enterprise", industry: "Fintech" },
    { id: 5, name: "Vantage Freight", tier: "Mid-Market", industry: "Logistics" },
    { id: 6, name: "Solstice Analytics", tier: "SMB", industry: "Software" },
  ];
  const reps: Rep[] = [
    { id: 1, name: "Arjun Okonkwo", team: "West" },
    { id: 2, name: "Mara Sato", team: "East" },
    { id: 3, name: "Felix Vidal", team: "West" },
    { id: 4, name: "Noor Haq", team: "Central" },
    { id: 5, name: "Diego Moreau", team: "East" },
  ];

  const qMonths: Record<string, string[]> = { Q1: ["01", "02", "03"], Q2: ["04", "05", "06"], Q3: ["07", "08", "09"], Q4: ["10", "11", "12"] };
  const plan: Record<string, { won: number; lost: number }> = {
    Q1: { won: 5, lost: 2 },
    Q2: { won: 8, lost: 3 },
    Q3: { won: 6, lost: 1 },
    Q4: { won: 4, lost: 2 },
  };

  const deals: Deal[] = [];
  let n = 0;
  for (const [q, mix] of Object.entries(plan)) {
    const months = qMonths[q];
    const add = (stage: string, count: number) => {
      for (let i = 0; i < count; i++) {
        n++;
        const month = months[i % 3];
        const day = String(((i * 7) % 27) + 1).padStart(2, "0");
        deals.push({
          name: `Deal ${q}-${n}`,
          account_id: (n % 6) + 1,
          rep_id: (n % 5) + 1,
          amount: 5000 + n * 1500,
          stage,
          created_date: `2024-${months[0]}-01`,
          close_date: `2024-${month}-${day}`,
        });
      }
    };
    add("closed_won", mix.won);
    add("closed_lost", mix.lost);
  }
  for (let i = 0; i < 4; i++) {
    n++;
    deals.push({ name: `Open Deal ${n}`, account_id: (n % 6) + 1, rep_id: (n % 5) + 1, amount: 8000 + n * 1000, stage: "open", created_date: "2024-05-01", close_date: null });
  }

  return { accounts, reps, deals };
}
