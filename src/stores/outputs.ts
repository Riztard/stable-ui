import { defineStore } from "pinia";
import { toRef, ref, watch } from "vue";
import { useUIStore } from "./ui";
import { useOptionsStore } from "./options";
import { loadAsync } from 'jszip';
import { ElMessage, type UploadFile } from 'element-plus';
import { useLocalStorage, useDebounce } from "@vueuse/core";
import { db, type ImageMetadata } from "@/utils/db";
import { useLiveQuery } from "@/utils/useLiveQuery";

export interface ImageData {
    id: number;
    image: string;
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

export const useOutputStore = defineStore("outputs", () => {
    const currentPage = ref(1);
    const sortBy = useLocalStorage<"Newest" | "Oldest">("sortOutputsBy", "Oldest");
    const currentLayout = useLocalStorage<"grid" | "dynamic">("currentImagesLayout", "dynamic");
    const filterBy = ref<"all" | "favourited" | "unfavourited" | 'unrated'>("all");
    const searchText = useLocalStorage("outputSearchText", "");
    const debouncedSearchText = useDebounce(searchText, 500);

    function resetPage() {
        currentPage.value = 1;
    }

    watch(filterBy, resetPage);
    watch(searchText, resetPage);

    async function getFilteredIds(): Promise<number[]> {
        if (!debouncedSearchText.value.trim()) return [];
        const search = debouncedSearchText.value.toLowerCase();
        let results: ImageMetadata[];
        if (filterBy.value === "favourited") {
            results = await db.imageMetadata.where("starred").equals(1).toArray();
        } else if (filterBy.value === "unfavourited") {
            results = await db.imageMetadata.where("starred").equals(0).toArray();
        } else if (filterBy.value === "unrated") {
            results = await db.imageMetadata.where("rated").equals(0).toArray();
        } else {
            results = await db.imageMetadata.toArray();
        }
        const filtered = results.filter((img) => 
            img.prompt?.toLowerCase().includes(search) ||
            img.modelName?.toLowerCase().includes(search) ||
            img.sampler_name?.toLowerCase().includes(search) ||
            img.scheduler?.toLowerCase().includes(search) ||
            img.extra_avi?.toLowerCase().includes(search) ||
            String(img.seed).includes(search)
        );
        return sortBy.value === "Newest" ? filtered.reverse().map(img => img.id) : filtered.map(img => img.id);
    }

    const outputsLength = useLiveQuery<number, number>(
        async () => {
            if (debouncedSearchText.value.trim()) {
                return (await getFilteredIds()).length;
            }
            if (filterBy.value === "all") return db.outputs.count();
            if (filterBy.value === "favourited") return db.outputs.where("starred").equals(1).count();
            if (filterBy.value === "unfavourited") return db.outputs.where("starred").equals(0).count();
            return db.outputs.where("rated").equals(0).count();
        },
        [ filterBy, debouncedSearchText ],
        { initialValue: 0 },
    );
    const currentOutputs = useLiveQuery<ImageData[], ImageData[]>(
        async () => {
            const store = useOptionsStore();
            if (debouncedSearchText.value.trim()) {
                const filteredIds = await getFilteredIds();
                const pageIds = store.pageless === "Enabled" 
                    ? filteredIds 
                    : filteredIds.slice((currentPage.value - 1) * store.pageSize, currentPage.value * store.pageSize);
                return db.outputs.bulkGet(pageIds) as Promise<ImageData[]>;
            }
            let sortedOutputs = filterBy.value === "all" ? db.outputs
                : filterBy.value === "favourited" ? db.outputs.where("starred").equals(1)
                : filterBy.value === "unfavourited" ? db.outputs.where("starred").equals(0)
                : db.outputs.where("rated").equals(0);
            if (sortBy.value === "Newest") sortedOutputs = sortedOutputs.reverse();
            if (store.pageless === "Enabled") return sortedOutputs.toArray();
            return sortedOutputs.offset((currentPage.value - 1) * store.pageSize).limit(store.pageSize).toArray();
        },
        [ toRef(useOptionsStore(), "pageless"), toRef(useOptionsStore(), "pageSize"), currentPage, sortBy, filterBy, debouncedSearchText ],
        { initialValue: [] },
    );

    /**
     * Prevents user images from being cleared automatically by the browser
     */
    async function persistStorage() {
        if (navigator.storage && navigator.storage.persist) {
            const isPersisted = await navigator.storage.persist();
            console.log(`Persisted storage granted: ${isPersisted}`);
        }
    }

    async function recoverLocalStorageOutputs() {
        const outputsLocalStorage = localStorage.getItem("outputs");
        if (!outputsLocalStorage) return;
        pushOutputs(JSON.parse(outputsLocalStorage));
        localStorage.removeItem("outputs");
    }

    persistStorage();
    recoverLocalStorageOutputs();

    async function ensureMetadata() {
        const metaCount = await db.imageMetadata.count();
        const outputCount = await db.outputs.count();
        if (metaCount === 0 && outputCount > 0) {
            const outputs = await db.outputs.toArray();
            const metadata = outputs.map(({ image, ...rest }) => rest);
            await db.imageMetadata.bulkPut(metadata);
        }
    }
    ensureMetadata();

    /**
     * Appends outputs
     * */
    async function pushOutputs(newOutputs: ImageData[]) {
        // The database auto increments the ID for us
        const newOutputsWithoutID = newOutputs.map(el => {
            // eslint-disable-next-line @typescript-eslint/no-unused-vars
            const { id, image, ...rest } = el;
            return rest;
        })
        const cleanOutputs = JSON.parse(JSON.stringify(newOutputsWithoutID));
        console.log("Inserting outputs into database", cleanOutputs)
        const resultingIDs = await db.outputs.bulkAdd(cleanOutputs, undefined, { allKeys: true }) as number[];
        const metadata = resultingIDs.map((id, idx) => ({ id, ...cleanOutputs[idx] }));
        await db.imageMetadata.bulkPut(metadata);
        return db.outputs.bulkGet(resultingIDs);
    }

    /**
     * Import images from a ZIP file
     */
    async function importFromZip(uploadFile: UploadFile) {
        const uiStore = useUIStore();

        if (!uploadFile.raw) return;
        if (!uploadFile.raw.type.includes("zip")) {
            uiStore.raiseError("Uploaded file needs to be a ZIP!", false);
            return;
        }
        const { files } = await loadAsync(uploadFile.raw);
        let outputsAppended = 0;
        let outputsFailed = 0;
        ElMessage({
            message: `Loading images...`,
            type: 'info',
        })
        const pushing = [];
        for (const [name, file] of Object.entries(files)) {
            const splitName = name.split(".");
            const fileType = splitName.slice(-1).join(".");
            const fileName = splitName.slice(0, -1).join(".");
            if (fileType === "webp" || fileType === "png" || fileType === "gif" || fileType === "jpg" || fileType === "jpeg") {
                // Async to speed up
                pushing.push(
                    new Promise(resolve => {
                        file.async("base64").then(async (webp) => {
                            if (!files[fileName+".json"]) {
                                outputsFailed++;
                                return resolve(null);
                            }
                            const json = JSON.parse(await files[fileName+".json"].async("text"));
                            outputsAppended++;
                            resolve({
                                id: -1,
                                image: `data:image/webp;base64,${webp}`,
                                ...json,
                                rated: json.rated ? 1 : 0,
                                starred: json.starred ? 1 : 0,
                            })
                        }).catch(err => {
                            uiStore.raiseError(`Error while importing image: ${err}`, false);
                            outputsFailed++;
                            return resolve(null);
                        });
                    })
                );
            }
        }
        const newImages = await Promise.all(pushing);
        pushOutputs(newImages.filter(image => image !== null) as ImageData[]);
        ElMessage({
            message: `Successfully imported ${outputsAppended}/${outputsAppended + outputsFailed} images!`,
            type: 'success',
        })
    }

    /**
     * Toggles whether or not an output corresponding to an ID is starred
     * */
    async function toggleStarred(id: number) {
        const output = await db.outputs.get(id);
        const newStarred = output?.starred ? 0 : 1;
        await db.outputs.update(id, { starred: newStarred });
        return db.imageMetadata.update(id, { starred: newStarred });
    }

    /**
     * Deletes an output corresponding to an ID
     * */
    async function deleteOutput(id: number) {
        await db.outputs.delete(id);
        return db.imageMetadata.delete(id);
    }

    /**
     * Deletes multiples outputs corresponding to their IDs
     * */
    async function deleteMultipleOutputs(ids: number[]) {
        const uiStore = useUIStore();
        uiStore.selected = [];
        uiStore.multiSelect = false;
        if (ids.length === await db.outputs.count()) {
            await db.outputs.clear();
            return db.imageMetadata.clear();
        }
        await db.outputs.bulkDelete(ids);
        return db.imageMetadata.bulkDelete(ids);
    }

    return {
        // Variables
        outputsLength,
        sortBy,
        filterBy,
        currentPage,
        currentOutputs,
        currentLayout,
        searchText,
        debouncedSearchText,
        // Actions
        deleteOutput,
        deleteMultipleOutputs,
        toggleStarred,
        pushOutputs,
        importFromZip,
    };
});
