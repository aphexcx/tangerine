export type NeutralWorld = {
  properties: readonly { name: string; address: string; units: readonly string[] }[];
  residents: readonly {
    name: string;
    firstName?: string | null;
    property?: string;
    unit: string;
    phone: string | null;
    email?: string | null;
  }[];
  openWorkOrders: readonly {
    property?: string;
    unit: string;
    title: string;
    description: string;
    priority: string;
    vendorAssigned?: boolean;
  }[];
};
