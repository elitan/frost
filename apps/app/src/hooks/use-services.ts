import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ContractInputs } from "@/contracts";
import { orpc } from "@/lib/orpc-client";

export function useServices(environmentId: string) {
  return useQuery({
    ...orpc.services.list.queryOptions({ input: { environmentId } }),
    enabled: !!environmentId,
  });
}

interface UseServiceOptions {
  refetchInterval?: number | false;
}

export function useService(id: string, options?: UseServiceOptions) {
  return useQuery({
    ...orpc.services.get.queryOptions({ input: { serviceId: id } }),
    enabled: Boolean(id),
    refetchInterval: options?.refetchInterval ?? false,
  });
}

export function useCreateService(environmentId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (
      data: Omit<ContractInputs["services"]["create"], "environmentId">,
    ) => orpc.services.create.call({ environmentId, ...data }),
    onSuccess: async () => {
      await queryClient.refetchQueries({
        queryKey: orpc.services.list.key({ input: { environmentId } }),
      });
      await queryClient.refetchQueries({
        queryKey: orpc.environments.get.key({
          input: { envId: environmentId },
        }),
      });
    },
  });
}

export function useUpdateService(id: string, environmentId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (
      data: Omit<ContractInputs["services"]["update"], "serviceId">,
    ) => orpc.services.update.call({ serviceId: id, ...data }),
    onSuccess: async () => {
      await queryClient.refetchQueries({
        queryKey: orpc.services.get.key({ input: { serviceId: id } }),
      });
      await queryClient.refetchQueries({
        queryKey: orpc.services.list.key({ input: { environmentId } }),
      });
      await queryClient.refetchQueries({
        queryKey: orpc.environments.get.key({
          input: { envId: environmentId },
        }),
      });
    },
  });
}

export function useDeleteService(environmentId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (serviceId: string) => orpc.services.delete.call({ serviceId }),
    onSuccess: async () => {
      await queryClient.refetchQueries({
        queryKey: orpc.services.list.key({ input: { environmentId } }),
      });
      await queryClient.refetchQueries({
        queryKey: orpc.environments.get.key({
          input: { envId: environmentId },
        }),
      });
    },
  });
}

export function useDeployService(id: string, environmentId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => orpc.services.deploy.call({ serviceId: id }),
    onSuccess: async () => {
      await queryClient.refetchQueries({
        queryKey: orpc.services.get.key({ input: { serviceId: id } }),
      });
      await queryClient.refetchQueries({
        queryKey: orpc.services.list.key({ input: { environmentId } }),
      });
      await queryClient.refetchQueries({
        queryKey: orpc.environments.get.key({
          input: { envId: environmentId },
        }),
      });
    },
  });
}

export function useWakeService(id: string, environmentId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => orpc.services.wake.call({ serviceId: id }),
    onSuccess: async () => {
      await queryClient.refetchQueries({
        queryKey: orpc.services.get.key({ input: { serviceId: id } }),
      });
      await queryClient.refetchQueries({
        queryKey: orpc.services.list.key({ input: { environmentId } }),
      });
    },
  });
}

export function useServiceVolumes(id: string) {
  return useQuery(
    orpc.services.getVolumes.queryOptions({ input: { serviceId: id } }),
  );
}

export function useServicePublicPorts(serviceId: string) {
  return useQuery({
    ...orpc.services.listPublicPorts.queryOptions({ input: { serviceId } }),
    enabled: !!serviceId,
  });
}

export function useAddServicePublicPort(serviceId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (
      data: Omit<ContractInputs["services"]["addPublicPort"], "serviceId">,
    ) => orpc.services.addPublicPort.call({ serviceId, ...data }),
    onSuccess: async () => {
      await queryClient.refetchQueries({
        queryKey: orpc.services.listPublicPorts.key({ input: { serviceId } }),
      });
      await queryClient.refetchQueries({
        queryKey: orpc.services.get.key({ input: { serviceId } }),
      });
    },
  });
}

export function useRemoveServicePublicPort(serviceId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (portId: string) =>
      orpc.services.removePublicPort.call({ serviceId, portId }),
    onSuccess: async () => {
      await queryClient.refetchQueries({
        queryKey: orpc.services.listPublicPorts.key({ input: { serviceId } }),
      });
    },
  });
}

export function useDiagnoseServicePublicPort(serviceId: string) {
  return useMutation({
    mutationFn: (
      data: Omit<ContractInputs["services"]["diagnosePublicPort"], "serviceId">,
    ) => orpc.services.diagnosePublicPort.call({ serviceId, ...data }),
  });
}

export function useDeployments(serviceId: string) {
  return useQuery({
    ...orpc.services.listDeployments.queryOptions({
      input: { serviceId },
    }),
    refetchInterval: 2000,
  });
}

export function useScanRepo() {
  return useMutation({
    mutationFn: (data: { repoUrl: string; branch: string; repoName: string }) =>
      orpc.github.scan.call(data),
  });
}

export function useBatchCreateServices(environmentId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: {
      repoUrl: string;
      branch: string;
      services: {
        name: string;
        dockerfilePath: string;
        buildContext: string;
        containerPort?: number;
      }[];
    }) => orpc.services.createBatch.call({ environmentId, ...data }),
    onSuccess: async () => {
      await queryClient.refetchQueries({
        queryKey: orpc.services.list.key({ input: { environmentId } }),
      });
      await queryClient.refetchQueries({
        queryKey: orpc.environments.get.key({
          input: { envId: environmentId },
        }),
      });
    },
  });
}
