import Dexie from 'dexie';
import type { Table } from 'dexie';
import type { ImageData } from '@/stores/outputs';
import { useUIStore } from '@/stores/ui';

export interface ImageMetadata {
    id: number;
    prompt?: string;
    sampler_name?: string;
    seed?: number;
    steps?: number;
    cfg_scale?: number;
    height?: number;
    width?: number;
    modelName?: string;
    starred?: 1 | 0;
    clip_skip?: number;
    frames?: number;
    scheduler?: string;
    extra_avi?: string;
    enable_hr?: 1 | 0;
    send_as_refimg?: 1 | 0;
}

export class OutputsDexie extends Dexie {
    outputs!: Table<ImageData>; 
    imageMetadata!: Table<ImageMetadata>;

    constructor() {
        super('stableui');

        // https://github.com/dexie/Dexie.js/issues/781
        // For migrating from the old outputs format

        this.version(0.2).stores({
            outputs: ''
        });
  
        this.version(0.3).stores({
            outputs: null,
            outputsTemp: '++id'
        }).upgrade(async tx => {
            const outputs = await tx.table('outputs').get("outputs");
            await tx.table('outputsTemp').bulkPut(JSON.parse(outputs));
        });
        
        this.version(0.4).stores({
            outputsTemp: null,
            outputs: `++id`
        }).upgrade(async tx => {
            const outputs = await tx.table('outputsTemp').toArray();
            await tx.table('outputs').bulkPut(outputs);
        });

        this.version(0.5).stores({
            outputs: `++id,starred,rated`,
        }).upgrade(async tx => {
            return await tx.table("outputs").toCollection().modify(output => {
                output.starred = Number(output.starred);
                output.rated = Number(output.rated);
            });
        });

        this.version(0.6).stores({
            outputs: `++id,starred,rated`,
            imageMetadata: `++id,starred,rated,modelName,sampler_name,scheduler`,
        }).upgrade(async tx => {
            const count = await tx.table('imageMetadata').count();
            if (count === 0) {
                const outputs = await tx.table('outputs').toArray();
                const metadata = outputs.map(({ image, ...rest }) => rest);
                await tx.table('imageMetadata').bulkPut(metadata);
            }
        });
    }
}

export const db = new OutputsDexie();

db.open()
    .catch(() => {
        useUIStore().raiseError("The image database failed to open! This usually happens when using Firefox in Private Browsing mode. Try disabling Private Browsing or using another browser.", true)
    })