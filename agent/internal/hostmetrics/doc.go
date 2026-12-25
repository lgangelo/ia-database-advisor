// Package hostmetrics lê as métricas do sistema operacional do servidor (E09-25, D-22). Só Linux
// por enquanto; nas outras plataformas compila e não coleta nada.
//
// Fonte: arquivos de /proc e statfs. Nenhum comando é executado e nenhum privilégio é pedido: o
// serviço roda como advisor-agent, dentro do isolamento da unit do systemd. O que não puder ser
// lido assim fica de fora, com o motivo (Omission), sem impedir o resto.
//
// Limites que vêm desse isolamento:
//   - ProtectHome=yes esconde /home, /root e /run/user: um sistema de arquivos montado ali não
//     aparece nem na lista de montagens do serviço;
//   - montagem dentro de diretório que o usuário advisor-agent não pode atravessar (0700 de outro
//     usuário) aparece na lista, mas o statfs é negado: vira Omission.
package hostmetrics
