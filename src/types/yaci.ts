/** A row of `stake/registrations` or `stake/deregistrations` */
export type YaciStakeCertificate = {
  address: string;
  type: "STAKE_REGISTRATION" | "STAKE_DEREGISTRATION";
  slot: number;
  tx_index: number;
  cert_index: number;
};
