export interface UpdateAsset { name:string; url:string; size:number; sha256:string }
export interface UpdateRelease { current:string; version:string; page:string; notes:string; assets:UpdateAsset[]; newer:boolean }
export interface MaintenanceStatus {
 version:string;
 mcp:boolean;
 codex?:{version:string;pathMatch:boolean;observedAt:number};
 ssh:number;
 sftp:{listed:number;failed:number};
 update:string;
 previous?:string;
 maintenance?:string;
}
